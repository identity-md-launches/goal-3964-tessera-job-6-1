/** Internal persistence port. Call only inside the operation's authorized
 * transaction, after intake verification and gates. The caller appends the
 * operation receipt and events on that same transaction. */
import { validateCanonicalRecord } from "../contracts/canonical/index.js";
import {
  ADMISSION_SUBJECT_FIELDS, effectiveDisposition, sameArtifactScope, validateAdmissionRecord,
  type AdmissionRecord, type AdmissionRecordType,
} from "../contracts/canonical/admission.js";
import {
  OPERATION_REF_PATTERN, PersistenceError, SUBJECT_FIELDS, type Head, type RevisionId,
  type StoredRevision, type StoreReader, type StoreTransaction,
} from "./contracts.js";
import { canonicalDigest, canonicalize } from "./jcs.js";
import { claimIntake } from "./intake-state.js";
import { admissionReferences } from "./references.js";

export const STORE_SUBJECT_FIELDS = Object.freeze({ ...SUBJECT_FIELDS, ...ADMISSION_SUBJECT_FIELDS });
export type AdmissionRevision = Omit<StoredRevision, "recordType" | "record"> & {
  readonly recordType: AdmissionRecordType;
  readonly record: AdmissionRecord;
};
export type StoreRow = StoredRevision | AdmissionRevision;
export type StoreHead = Omit<Head, "recordType"> & { readonly recordType: StoreRow["recordType"] };

export function isAdmissionType(type: unknown): type is AdmissionRecordType {
  return typeof type === "string" && Object.hasOwn(ADMISSION_SUBJECT_FIELDS, type);
}
export function admissionSubjectIdOf(record: AdmissionRecord): string {
  return (record as unknown as Record<string, string>)[ADMISSION_SUBJECT_FIELDS[record.recordType]];
}
export function admissionPreviousRevisionOf(record: AdmissionRecord): RevisionId | null {
  return record.recordType === "admission-policy" || record.recordType === "archive-candidate"
    ? record.previousRevisionId ?? null : null;
}

function requireValid(value: unknown): asserts value {
  if (!value) throw new PersistenceError("invalid-record", "Invalid admission record set or reference");
}
const same = (a: unknown, b: unknown) => canonicalize(a) === canonicalize(b);

export function checkAdmissionRow(row: StoreRow): void {
  if (!isAdmissionType(row.recordType)) return;
  // Canonical parsing creates null-prototype objects. AJV uniqueItems
  // compares nested values using Object.prototype.valueOf.
  const result = validateAdmissionRecord(structuredClone(row.record));
  if (!result.valid || result.value.recordType !== row.recordType
    || admissionSubjectIdOf(result.value) !== row.subjectId || result.value.revisionId !== row.revisionId
    || admissionPreviousRevisionOf(result.value) !== row.previousRevisionId
    || canonicalDigest(result.value) !== row.sha256) {
    throw new PersistenceError("integrity", "Inconsistent admission revision");
  }
}

// Both adapters use one sequence, snapshot, subject namespace and ledger.
// Widen only the structural read port, leaving generic write requests closed.
export interface AdmissionReader {
  head(id: string): Promise<StoreHead | null>;
  heads(ids: readonly string[]): Promise<ReadonlyMap<string, StoreHead>>;
  revision(id: RevisionId): Promise<StoreRow | null>;
  listRevisions(after: number, limit: number): Promise<readonly StoreRow[]>;
}
export function admissionReader(reader: StoreReader): AdmissionReader { return reader; }

type Writer = (rows: readonly AdmissionRevision[]) => Promise<void>;
const writers = new WeakMap<StoreTransaction, Writer>();
export function bindAdmissionWriter(tx: StoreTransaction, writer: Writer): StoreTransaction {
  writers.set(tx, writer);
  return tx;
}

async function validateLinks(reader: AdmissionReader, batch: Map<string, AdmissionRecord>, record: AdmissionRecord) {
  const byRevision = new Map<string, StoreRow>();
  const bySubject = new Map<string, StoreRow>();
  const refs = admissionReferences(record);
  for (const ref of refs) {
    const revision = ref.revisionId ?? (await reader.head(ref.id))?.revisionId;
    requireValid(revision);
    if (batch.has(revision)) continue;
    const row = byRevision.get(revision) ?? await reader.revision(revision);
    requireValid(row);
    byRevision.set(revision, row);
    if (!ref.revisionId) bySubject.set(row.subjectId, row);
  }
  checkAdmissionLinks(batch, record, byRevision, bySubject, refs);
}

// The archive reader supplies the prefix before this operation. The live
// writer fetches just the same pins from the transaction's snapshot.
export function checkAdmissionLinks(batch: ReadonlyMap<string, AdmissionRecord>, record: AdmissionRecord,
  byRevision: ReadonlyMap<string, StoreRow>, heads: ReadonlyMap<string, StoreRow>,
  refs: ReturnType<typeof admissionReferences> = admissionReferences(record)): void {
  const resolved = new Map<string, StoreRow["record"]>();
  for (const ref of refs) {
    const revision = ref.revisionId ?? heads.get(ref.id)?.revisionId;
    requireValid(revision);
    const local = batch.get(revision);
    // Historical links must already exist, unlike the reciprocal archive pins.
    if (/^\/(prior|previousDetermination)\//.test(ref.field)) requireValid(!local);
    const row = byRevision.get(revision);
    const target = local ?? row?.record;
    requireValid(target && target.revisionId === revision && target.recordType === ref.type
      && (local ? admissionSubjectIdOf(local) : row?.subjectId) === ref.id);
    if ("collectionId" in target) {
      requireValid(target.collectionId === record.collectionId);
    } else {
      requireValid(validateCanonicalRecord(target).valid);
    }
    if (ref.entryKeys) {
      requireValid(target.recordType === "package-manifest");
      const keys = new Set(target.components.map(c => c.entryKey));
      requireValid(ref.entryKeys.every(k => keys.has(k)));
    }
    if ("candidate" in target && "candidate" in record) {
      requireValid(target.candidate.candidateId === record.candidate.candidateId);
      if (target.recordType === "admission-review" || target.recordType === "admission-assessment") {
        requireValid(same(target.candidate, record.candidate));
      }
    }
    resolved.set(revision, target);
  }
  if ("policy" in record) {
    const policy = resolved.get(record.policy.policyRevisionId);
    requireValid(policy?.recordType === "admission-policy" && policy.policyVersion === record.policy.policyVersion
      && record.policy.clauseKeys.every(key => policy.clauses.some(c => c.clauseKey === key)));
  }
  if (record.recordType === "access-determination" && record.previousDetermination) {
    const prior = resolved.get(record.previousDetermination.determinationRevisionId);
    requireValid(prior?.recordType === "access-determination" && sameArtifactScope(record.scope, prior.scope));
  }
  if (record.recordType === "admission-decision") {
    const disposition = effectiveDisposition(record);
    for (const body of ["core" in disposition && disposition.core, "registry" in disposition && disposition.registry]) {
      if (!body) continue;
      const archive = batch.get(body.archiveRecord.archiveRecordRevisionId);
      requireValid(archive && "archiveClass" in archive && archive.decision.decisionRevisionId === record.revisionId);
    }
  }
  if ("archiveClass" in record) {
    const decision = batch.get(record.decision.decisionRevisionId);
    const candidate = resolved.get(record.candidate.candidateRevisionId);
    requireValid(decision?.recordType === "admission-decision" && same(record.candidate, decision.candidate)
      && same(record.policy, decision.policy) && candidate?.recordType === "archive-candidate"
      && same(record.subject, candidate.subject));
    const d = effectiveDisposition(decision);
    requireValid(d.outcome === record.decision.outcome);
    if (record.archiveClass === "core") {
      requireValid("core" in d && d.core.archiveRecord.archiveRecordRevisionId === record.revisionId
        && same(d.core.intake, record.intake) && same(d.core.scope, record.scope)
        && same(d.core.access, record.access) && same(d.core.incompleteCoverage, record.incompleteCoverage)
        && same(record.coverage, d.outcome === "partial"
          ? { kind: "partial", permittedBy: d.permittedBy, exclusions: d.exclusions } : { kind: "stated-scope" }));
      const access = resolved.get(record.access.determinationRevisionId);
      requireValid(access?.recordType === "access-determination" && access.result === "allowed"
        && sameArtifactScope(access.scope, record.scope));
    } else {
      requireValid("registry" in d && d.registry.archiveRecord.archiveRecordRevisionId === record.revisionId
        && same(d.registry.scope, record.scope) && same(d.registry.files, record.files));
    }
    if (d.outcome === "both") {
      const other = record.archiveClass === "core" ? d.registry : d.core;
      requireValid(record.links.some(l => l.relation === "dual-representation" && same(l.archiveRecord, other.archiveRecord)));
    }
  }
}

export async function appendAdmissionRecords(tx: StoreTransaction, operationRef: string,
  records: readonly AdmissionRecord[]): Promise<readonly AdmissionRevision[]> {
  const write = writers.get(tx);
  if (!write || typeof operationRef !== "string" || !OPERATION_REF_PATTERN.test(operationRef)
    || !Array.isArray(records) || !records.length) throw new PersistenceError("invalid-request", "Invalid admission append");
  const batch = new Map<string, AdmissionRecord>();
  const subjects = new Set<string>();
  for (const input of JSON.parse(canonicalize(records))) {
    const result = validateAdmissionRecord(input);
    requireValid(result.valid);
    const record = result.value;
    const id = admissionSubjectIdOf(record);
    requireValid(!batch.has(record.revisionId) && !subjects.has(id));
    batch.set(record.revisionId, record);
    subjects.add(id);
  }
  const reader = admissionReader(tx);
  // Held Findings do not appear in existingRevisions. Guard every proposed
  // revision, including derived archives, while the store's writer lock is held.
  await claimIntake.admission.checkRevisionsAvailable(tx, [...batch.keys()]);
  if ((await tx.existingRevisions([...batch.values()].map(r => r.revisionId))).size) {
    throw new PersistenceError("revision-exists", "Admission revision already exists");
  }
  // An ordinary artifact subject may be an opaque revision URN.
  requireValid(!(await reader.heads([...batch.keys()])).size);
  const heads = await reader.heads([...subjects]);
  let sequence = (await tx.counts()).revisions;
  const rows: AdmissionRevision[] = [];
  for (const record of batch.values()) {
    const subjectId = admissionSubjectIdOf(record);
    const head = heads.get(subjectId);
    const previousRevisionId = admissionPreviousRevisionOf(record);
    if ((head?.revisionId ?? null) !== previousRevisionId || head && head.recordType !== record.recordType) {
      throw new PersistenceError("stale-revision", "Admission head changed");
    }
    if (previousRevisionId) {
      const prior = (await reader.revision(previousRevisionId))?.record;
      requireValid(prior && "collectionId" in prior && prior.collectionId === record.collectionId
        && prior.recordType === record.recordType && admissionSubjectIdOf(prior) === subjectId);
    }
    await validateLinks(reader, batch, record);
    rows.push({ sequence: ++sequence, operationRef, recordType: record.recordType, subjectId,
      revisionId: record.revisionId, previousRevisionId, record, sha256: canonicalDigest(record) });
  }
  await write(rows);
  return rows;
}
