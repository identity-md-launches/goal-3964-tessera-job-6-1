/** Collection-scoped operations that never append a decision or archive record. */
import { types } from "node:util";
import { readAdmissionCurrent, type AdmissionCurrent } from "../admission/current.js";
import { readAdmissionIntake } from "../admission/intake.js";
import {
  effectiveDisposition, sameArtifactScope, validateAdmissionRecord,
  type AccessDeterminationRecord, type AdmissionAction, type AdmissionAssessmentRecord,
  type AdmissionPolicyRecord, type AdmissionReassessmentRecord, type AdmissionRecord,
  type AdmissionReviewRecord, type ArchiveCandidateRecord, type Recusal,
} from "../contracts/canonical/admission.js";
import { runAdmission } from "./admission-ledger.js";
import { publicProse } from "./admission-private.js";
import { admissionReader } from "./admission-store.js";
import { PersistenceError, type OperationResult, type OperationsOptions, type RevisionId, type StoreTransaction } from "./contracts.js";
import { discover } from "./discovery.js";
import { claimIntake } from "./intake-state.js";
import { canonicalDigest } from "./jcs.js";

type CurationRecord = AdmissionPolicyRecord | ArchiveCandidateRecord | AdmissionAssessmentRecord
  | AdmissionReviewRecord | AccessDeterminationRecord | AdmissionReassessmentRecord;

export interface CurationRequest<R extends CurationRecord> {
  readonly operationRef: string;
  readonly record: R;
}

function valid(condition: unknown): asserts condition {
  if (!condition) throw new PersistenceError("invalid-record", "Invalid public admission record");
}

function authorized(condition: unknown): asserts condition {
  if (!condition) throw new PersistenceError("denied", "Admission authority required");
}

function current(condition: unknown): asserts condition {
  if (!condition) throw new PersistenceError("stale-revision", "Admission reference changed");
}

/** A recusal cannot confer a grant. The designated replacement must actually
 * exercise the collection's decision grant in this operation. */
export function checkReplacementAuthority(recusals: readonly Recusal[], actorId: string): void {
  for (const recusal of recusals) {
    authorized(recusal.actorId !== actorId);
    if (recusal.replacement.kind === "designated") authorized(recusal.replacement.actorId === actorId);
  }
}

/** The operation of the intake that published a manifest revision, or undefined. */
async function publishingIntake(tx: StoreTransaction, manifestRevisionId: RevisionId) {
  let cursor: string | null = null;
  do {
    const page = await discover(tx, { kind: "inbound", targetKind: "revision", id: manifestRevisionId,
      ...(cursor === null ? {} : { cursor }) });
    for (const link of page.items) {
      if (!("field" in link) || !/^\/(?:partRevisionIds\/\d+|manifest\/manifestRevisionId)$/.test(link.field)) continue;
      const row = await tx.revision(link.revisionId);
      if (row?.record.recordType === "intake-disposition") return row;
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return undefined;
}

/**
 * Operations of every intake the records name: directly, through a candidate or
 * one of its revisions, or through a manifest. Null when they name none, as a
 * policy does, since nothing then narrows which sealed content they could repeat.
 */
async function intakeOperations(tx: StoreTransaction, records: readonly AdmissionRecord[]): Promise<string[] | null> {
  const operations = new Set<string>();
  const covered = new Set<string>();
  const manifests: RevisionId[] = [];
  const reader = admissionReader(tx);
  type Row = NonNullable<Awaited<ReturnType<typeof reader.revision>>>;
  const cover = ({ record, operationRef }: Pick<Row, "record" | "operationRef">) => {
    if (record.recordType !== "intake-disposition") return;
    operations.add(operationRef);
    covered.add(record.manifest.manifestRevisionId);
    if (record.schemaVersion === "2") for (const part of record.partRevisionIds) covered.add(part);
  };
  const queue = new Set(JSON.stringify(records).match(/urn:tessera:revision:[a-f0-9-]{36}/g));
  // A Set also visits what is added while iterating, and each revision once.
  for (const id of queue) {
    if (covered.has(id)) continue;
    const row = await reader.revision(id as RevisionId);
    if (row?.record.recordType === "archive-candidate") {
      const { intake, previousRevisionId } = row.record;
      if (intake) queue.add(intake.intakeRevisionId);
      if (previousRevisionId) queue.add(previousRevisionId);
    } else if (row?.record.recordType === "package-manifest") {
      manifests.push(row.record.revisionId);
    } else if (row) cover(row);
  }
  for (const id of manifests) {
    if (covered.has(id)) continue;
    const row = await publishingIntake(tx, id);
    if (row) cover(row);
  }
  return operations.size ? [...operations] : null;
}

// Structured citations are also checked by the append port. Check embedded
// identifiers in public prose without retrieving or enumerating sealed data.
// The store then compares the prose with the held Findings of the same intake.
// It answers only by refusing. Authors remain responsible for a paraphrase.
export async function checkPublicAdmissionReferences(tx: StoreTransaction, records: readonly AdmissionRecord[],
  operationRef: string): Promise<void> {
  const local = new Set(records.map(r => r.revisionId));
  const revisions = new Set<RevisionId>();
  const findings = new Set<string>();
  const publicText = JSON.stringify([operationRef, records]);
  for (const [id, kind] of publicText.matchAll(/urn:tessera:(finding|revision):[a-f0-9-]{36}/gi)) {
    if (kind.toLowerCase() === "finding") findings.add(id);
    else if (!local.has(id as RevisionId)) revisions.add(id as RevisionId);
  }
  if (findings.size) {
    const heads = await admissionReader(tx).heads([...findings]);
    for (const id of findings) valid(heads.get(id)?.recordType === "finding");
  }
  if (revisions.size) valid((await tx.existingRevisions([...revisions])).size === revisions.size);
  await claimIntake.admission.checkTextAvailable(tx, [operationRef, ...publicProse(records)],
    await intakeOperations(tx, records));
}

async function checkDetermination(tx: StoreTransaction, state: AdmissionCurrent, record: AccessDeterminationRecord) {
  const { scope, basis, collectionId, previousDetermination } = record;
  state.checkPreviousDetermination(collectionId, scope, previousDetermination);
  // D-08 supplies the explicit conclusion. Never infer one from a source,
  // licence, or link. The schema also requires evidence for an allowance.
  if (record.result === "allowed") {
    const statement = basis.statement.trim();
    valid(!/^(?:[a-z][a-z0-9+.-]*:|www\.)\S+$/i.test(statement));
    valid(!/^(?:public(?:ly available)?|available to the public|public download)\.?$/i.test(statement));
  }
  // Entry pins and membership are checked on append. A compact scope also
  // asserts counts and a digest over the entire verified manifest chain.
  if (scope.kind === "complete-intake") {
    const intake = await readAdmissionIntake(tx, scope.intake.intakeRevisionId);
    const first = intake.manifests[0];
    valid(intake.intakeId === scope.intake.intakeId && scope.manifest.manifestId === first.manifestId
      && scope.manifest.manifestRevisionId === first.manifestRevisionId && scope.partCount === intake.manifests.length
      && scope.entryCount === intake.entries.length
      && scope.partsDigest === canonicalDigest(intake.manifests.map(part => part.sha256)));
  }
}

async function checkFresh(tx: StoreTransaction, state: AdmissionCurrent, record: CurationRecord,
  actorId: string, capabilityId: string, action: AdmissionAction) {
  const { collectionId } = record;
  switch (record.recordType) {
    case "admission-policy":
      authorized(record.publishedBy.actorId === actorId);
      // The write port compares previousRevisionId to the policy subject's
      // head, which may be scheduled and not yet the effective publication.
      break;
    case "archive-candidate": {
      const by = record.submittedBy;
      authorized(by.actorId === actorId && by.capabilityId === capabilityId && by.action === action);
      const head = state.candidateHead(collectionId, record.candidateId);
      current(head?.revisionId === record.previousRevisionId);
      if (head) authorized(head.submittedBy.actorId === actorId);
      if (record.intake) {
        const intake = await readAdmissionIntake(tx, record.intake.intakeRevisionId);
        valid(record.intake.intakeId === intake.intakeId);
      }
      break;
    }
    case "admission-assessment":
    case "admission-review": {
      const by = record.recordType === "admission-review" ? record.recordedBy : record.assessedBy;
      authorized(by.actorId === actorId);
      state.requireCandidate(collectionId, record.candidate);
      const policy = state.requirePolicy(collectionId, record.policy);
      valid(record.considered.every(c => policy.archiveClasses.includes(c)));
      if (record.recordType === "admission-assessment") {
        if (record.evaluation.kind === "eligibility") {
          const criteria = new Set(policy.clauses.filter(c => c.kind === "criterion").map(c => c.clauseKey));
          valid(record.evaluation.criteria.every(c => criteria.has(c.clauseKey)));
        }
      } else {
        checkReplacementAuthority(record.recusals, actorId);
        for (const pin of record.assessments) {
          const assessment = (await admissionReader(tx).revision(pin.admissionAssessmentRevisionId))?.record;
          valid(assessment?.recordType === "admission-assessment");
          state.requirePolicy(collectionId, assessment.policy);
        }
      }
      break;
    }
    case "access-determination": {
      const by = record.authority;
      authorized(by.actorId === actorId && by.capabilityId === capabilityId && by.action === action);
      await checkDetermination(tx, state, record);
      break;
    }
    case "admission-reassessment": {
      const by = record.requestedBy;
      authorized(by.actorId === actorId && by.capabilityId === capabilityId && by.action === action);
      const candidate = state.requireCandidate(collectionId, record.candidate);
      const prior = state.checkPriorDecision(collectionId, candidate.candidateId, record.decision);
      current(prior);
      if (record.access) {
        const access = (await admissionReader(tx).revision(record.access.determinationRevisionId))?.record;
        valid(access?.recordType === "access-determination" && access.collectionId === collectionId);
        const disposition = effectiveDisposition(prior);
        if ("core" in disposition) valid(sameArtifactScope(disposition.core.scope, access.scope));
        state.checkPreviousDetermination(collectionId, access.scope, record.access);
      }
      break;
    }
  }
}

// Only read routing fields before the ledger bounds and snapshots the request.
function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || types.isProxy(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor?.enumerable ? descriptor.value : undefined;
}

type Handler<R extends CurationRecord> =
  (actor: unknown, capability: unknown, request: CurationRequest<R>) => Promise<OperationResult>;

export interface AdmissionCuration {
  readonly publishPolicy: Handler<AdmissionPolicyRecord>;
  /** Include previousRevisionId and revisionReason for a submitter revision. */
  readonly submit: Handler<ArchiveCandidateRecord>;
  readonly assess: Handler<AdmissionAssessmentRecord>;
  readonly review: Handler<AdmissionReviewRecord>;
  readonly determine: Handler<AccessDeterminationRecord>;
  readonly reassess: Handler<AdmissionReassessmentRecord>;
}

export function createAdmissionCuration(
  options: Pick<OperationsOptions, "store" | "authorizer" | "limits" | "clock">,
): AdmissionCuration {
  const { store, authorizer, limits, clock } = options;

  function handler<K extends CurationRecord["recordType"]>(kind: K, required: AdmissionAction) {
    type RecordForKind = Extract<CurationRecord, { recordType: K }>;
    return (actor: unknown, capability: unknown, request: CurationRequest<RecordForKind>): Promise<OperationResult> => {
      const input = field(request, "record");
      const action = kind === "admission-reassessment" && field(field(input, "requestedBy"), "action") === "admission.decide"
        ? "admission.decide" : required;
      return runAdmission({
        store, authorizer, limits, clock, actor, capability, action,
        operationRef: field(request, "operationRef") as string,
        collectionId: field(input, "collectionId") as string,
        request: { kind, request },
        async validateFresh(tx, context) {
          const data = context.request.request;
          valid(Object.keys(data).length === 2 && data.operationRef === context.operationRef);
          const parsed = validateAdmissionRecord(data.record);
          valid(parsed.valid && parsed.value.recordType === kind && parsed.value.collectionId === context.collectionId);
          const state = await readAdmissionCurrent(tx, context.at);
          await checkFresh(tx, state, parsed.value, context.actorId, context.capabilityId, context.action);
          await checkPublicAdmissionReferences(tx, [parsed.value], context.operationRef);
          return { records: [parsed.value] };
        },
      });
    };
  }

  return Object.freeze({
    publishPolicy: handler("admission-policy", "admission.decide"),
    submit: handler("archive-candidate", "admission.submit"),
    assess: handler("admission-assessment", "admission.decide"),
    review: handler("admission-review", "admission.decide"),
    determine: handler("access-determination", "access.determine"),
    reassess: handler("admission-reassessment", "admission.submit"),
  });
}
