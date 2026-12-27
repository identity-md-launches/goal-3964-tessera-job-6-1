import {
  validateFindingRecord, validatePackageManifestRecord, validateSourceRecord, validateVersionedIntakeDispositionRecord,
  type ComponentPresence, type FindingId, type FindingRecord, type IntakeDisposition, type IntakeId,
  type ManifestComponent, type ManifestId, type PackageManifestRecord, type RevisionId,
} from "../contracts/canonical/index.js";
import {
  MAX_DISCOVERY_PAGE, OPERATION_REF_PATTERN, PersistenceError, previousRevisionOf, subjectIdOf,
  type DiscoveryLink, type StoredRevision, type StoreReader,
} from "../persistence/contracts.js";
import { discover, prepareDiscovery } from "../persistence/discovery.js";
import { canonicalDigest } from "../persistence/jcs.js";
import { verifyOperationReceipt } from "../persistence/operations.js";
import { recordReferences } from "../persistence/references.js";

export interface AdmissionManifest {
  readonly manifestId: ManifestId;
  readonly manifestRevisionId: RevisionId;
  readonly sha256: string;
}

export interface AdmissionEntry {
  readonly manifestRevisionId: RevisionId;
  readonly entryKey: string;
  readonly presence: ComponentPresence;
}

export interface AdmissionFinding {
  readonly findingId: FindingId;
  readonly revisionId: RevisionId;
  readonly manifestRevisionId: RevisionId;
  readonly entryKey: string | null;
  readonly kind: "observation" | "incomplete-coverage";
  /** An observation can itself report limited coverage, even before the separate summary is released. */
  readonly incomplete: boolean;
}

export interface AdmissionIntake {
  readonly intakeId: IntakeId;
  readonly intakeRevisionId: RevisionId;
  readonly operationRef: string;
  readonly disposition: IntakeDisposition;
  readonly manifests: readonly AdmissionManifest[];
  readonly entries: readonly AdmissionEntry[];
  readonly findings: readonly AdmissionFinding[];
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new PersistenceError("incomplete", "Unverifiable public intake");
}

function checkRow(row: StoredRevision, id: string) {
  check(row.revisionId === id && row.record.revisionId === id && row.recordType === row.record.recordType &&
    row.subjectId === subjectIdOf(row.record) && row.previousRevisionId === previousRevisionOf(row.record) &&
    row.sha256 === canonicalDigest(row.record) &&
    typeof row.operationRef === "string" && OPERATION_REF_PATTERN.test(row.operationRef));
}

async function point(reader: StoreReader, id: string, through: number) {
  const page = await discover(reader, { kind: "revision", id });
  const row = page.items[0];
  check(page.index.indexedThrough === through && page.nextCursor === null && page.items.length === 1 &&
    "record" in row && row.sequence > 0 && row.sequence <= through);
  checkRow(row, id);
  return row;
}

// Record just the identities and digests actually checked by the receipt verifier.
// Its expansion covers compact creates, authenticated batches and v2 part creates.
// A matching revision ID alone cannot authenticate a divergent discovery result.
async function effects(reader: StoreReader, target: StoredRevision) {
  const entry = await reader.operation(target.operationRef);
  check(entry && entry.operationRef === target.operationRef && entry.type === "records.create" &&
    entry.revisions[target.sequence - entry.events.first]?.revisionId === target.revisionId);
  const rows = new Map<number, string>();
  let source: StoredRevision | undefined;
  const snapshot: StoreReader = {
    ...reader,
    async operation(ref) {
      const batch = await reader.operation(ref);
      check(batch && batch.operationRef === ref && batch.type === "records.create" &&
        batch.actorId === entry.actorId && batch.capabilityId === entry.capabilityId);
      return batch;
    },
    revision: id => reader.revision(id),
    existingRevisions: ids => reader.existingRevisions(ids),
    listEvents: (after, limit) => reader.listEvents(after, limit),
    listOperations: (after, limit) => reader.listOperations(after, limit),
    async listRevisions(after, limit) {
      const page = await reader.listRevisions(after, limit);
      for (const row of page) {
        check(!rows.has(row.sequence));
        if (row.recordType === "source") source = row;
        rows.set(row.sequence, identity(row));
      }
      return page;
    },
  };
  await verifyOperationReceipt(snapshot, entry);
  return { rows, source };
}

function identity(row: StoredRevision) {
  return canonicalDigest([row.operationRef, row.recordType, row.subjectId, row.revisionId, row.previousRevisionId, row.sha256]);
}

function consume(rows: Map<number, string>, row: StoredRevision) {
  check(row.previousRevisionId === null && rows.get(row.sequence) === identity(row));
  rows.delete(row.sequence);
}

async function* inbound(reader: StoreReader, targetKind: "revision" | "subject", id: string,
  through: number): AsyncGenerator<DiscoveryLink> {
  let cursor: string | null = null;
  let sequence = 0;
  let ordinal = 0;
  do {
    const query = { kind: "inbound", targetKind, id, limit: MAX_DISCOVERY_PAGE,
      ...(cursor === null ? {} : { cursor }) } as const;
    const page = await discover(reader, query);
    check(page.index.indexedThrough === through && page.items.length <= query.limit &&
      (page.items.length > 0 || (cursor === null && page.nextCursor === null)));
    for (const link of page.items) {
      check("ordinal" in link && link.id === id && link.kind === targetKind && link.sequence <= through &&
        (link.sequence > sequence || (link.sequence === sequence && link.ordinal > ordinal)));
      ({ sequence, ordinal } = link);
      yield link;
    }
    cursor = page.nextCursor;
    if (cursor !== null) {
      const { after } = prepareDiscovery({ ...query, cursor });
      check(after.sequence === sequence && after.ordinal === ordinal);
    }
  } while (cursor !== null);
}

function checkLink(row: StoredRevision, link: DiscoveryLink) {
  const reference = recordReferences(row.record)[link.ordinal - 1];
  check(row.sequence === link.sequence && row.subjectId === link.subjectId && row.revisionId === link.revisionId &&
    reference?.kind === link.kind && reference.field === link.field && reference.id === link.id);
}

async function* publicFindings(reader: StoreReader, through: number, disposition: StoredRevision,
  part: PackageManifestRecord, index: number): AsyncGenerator<StoredRevision> {
  const citations = new Map<string, DiscoveryLink>();
  const pin = disposition.record.schemaVersion === "2" ? `/partRevisionIds/${index}` : "/manifest/manifestRevisionId";
  let pinned = false;
  for await (const link of inbound(reader, "revision", part.revisionId, through)) {
    if (link.revisionId === disposition.revisionId) {
      checkLink(disposition, link);
      if (link.field === pin) pinned = true;
      continue;
    }
    if (link.field !== "/manifest/manifestRevisionId") continue;
    const found = await point(reader, link.revisionId, through);
    checkLink(found, link);
    if (found.recordType === "completeness-assessment") continue;
    citations.set(link.revisionId, link);
    yield found;
  }
  check(pinned);

  // Later releases are outside the intake receipt. Check the independent
  // subject postings too, so a missing revision posting cannot hide one.
  for await (const link of inbound(reader, "subject", part.manifestId, through)) {
    if (link.field !== "/manifest/manifestId" || !link.subjectId.startsWith("urn:tessera:finding:")) continue;
    const cited = citations.get(link.revisionId);
    if (cited) {
      check(link.sequence === cited.sequence && link.subjectId === cited.subjectId && link.ordinal === 1);
      citations.delete(link.revisionId);
    } else {
      const other = await point(reader, link.revisionId, through);
      checkLink(other, link);
      check(other.record.recordType === "finding" && other.record.manifest.manifestRevisionId !== part.revisionId);
    }
  }
  check(citations.size === 0);
}

export interface AdmissionFindingContext {
  readonly part: PackageManifestRecord;
  readonly scanner: string;
  readonly components: ReadonlyMap<string, ManifestComponent>;
  readonly total: number;
}

// Match the projection's controlled envelope, never keywords in scanner-supplied detail.
// Legacy seals without a local intake can be classified but never establish Core eligibility.
export function admissionFinding(record: FindingRecord, context?: AdmissionFindingContext): AdmissionFinding {
  const { finding, findingId, revisionId, manifest: { manifestRevisionId } } = record;
  check(finding.findingId === findingId && finding.result.kind === "assessment" &&
    finding.evidence.length === 1 && finding.evidence[0] === manifestRevisionId.replace(":revision:", ":evidence:"));
  if (context) {
    const { part, scanner } = context;
    check(record.manifest.manifestId === part.manifestId && manifestRevisionId === part.revisionId &&
      finding.assessor.kind === "source" && finding.assessor.sourceId === part.sourceId && finding.method.version === scanner);
  }
  const incomplete = finding.limitations[0] === "Inspection was incomplete. Other observations may be missing.";
  check(finding.limitations.length === 1 &&
    (incomplete || finding.limitations[0] === "Limited to scanner observations. No behavioral assessment."));
  const prefix = `Manifest revision ${manifestRevisionId}, `;
  const { coverage } = finding.scope;
  const { conclusion } = finding.result;
  const base = { findingId, revisionId, manifestRevisionId, incomplete };
  check(coverage.startsWith(prefix));
  const summary = /^(0|[1-9]\d*) completed files listed$/.exec(coverage.slice(prefix.length));
  if (summary) {
    check(incomplete && (!context || summary[1] === String(context.total)));
    return { ...base, entryKey: null, kind: "incomplete-coverage" };
  }
  const match = /^entry (file-[1-9]\d*), (0|[1-9]\d*) bytes, SHA-256 ([a-f0-9]{64})$/.exec(coverage.slice(prefix.length));
  check(match);
  const [, entryKey, size, hash] = match;
  if (context) {
    const component = context.components.get(entryKey);
    check(component && component.relationship === "byteLength=" + size &&
      component.fingerprints?.some(fp => fp.algorithm === "sha-256" && fp.digest === hash));
  }
  if (conclusion === "Scanner reported incomplete coverage of this file.") {
    check(incomplete);
    return { ...base, entryKey, kind: "incomplete-coverage" };
  }
  const reported = "Scanner reported ";
  check(conclusion.startsWith(reported));
  const fact = JSON.parse(conclusion.slice(reported.length));
  check(typeof fact?.kind === "string" && typeof fact.detail === "string");
  return { ...base, entryKey, kind: "observation" };
}

/** Public evidence only. The caller owns the transaction, private checks and all admission decisions. */
export async function readAdmissionIntake(reader: StoreReader, intakeRevisionId: string): Promise<AdmissionIntake> {
  try {
    const { revisions: through } = await reader.counts();
    const row = await point(reader, intakeRevisionId, through);
    const disposition = row.record;
    check(disposition.recordType === "intake-disposition" && validateVersionedIntakeDispositionRecord(disposition).valid);
    const { operationRef } = row;
    const { rows: pending, source } = await effects(reader, row);
    consume(pending, row);
    // discover expands v2 via readParts. Never accept a caller's list or a prefix.
    const parts = disposition.schemaVersion === "2" ? row.manifestParts :
      [await point(reader, disposition.manifest.manifestRevisionId, through)];
    check(parts && parts.length > 0);
    const first = parts[0];
    check(first.subjectId === disposition.manifest.manifestId && first.revisionId === disposition.manifest.manifestRevisionId);
    check(source && source.sequence === first.sequence - 1 && source.operationRef === first.operationRef &&
      source.record.recordType === "source" && validateSourceRecord(source.record).valid);
    checkRow(source, source.revisionId);
    consume(pending, source);

    const manifests: AdmissionManifest[] = [];
    const entries: AdmissionEntry[] = [];
    const findings: AdmissionFinding[] = [];
    const compact = first.operationRef === operationRef;
    check(!compact || disposition.schemaVersion === "1");
    for (const [i, part] of parts.entries()) {
      checkRow(part, disposition.schemaVersion === "2" ? disposition.partRevisionIds[i] : disposition.manifest.manifestRevisionId);
      consume(pending, part);
      const manifest = part.record;
      check(part.sequence === first.sequence + i && part.sequence < row.sequence &&
        (compact || part.operationRef === "part:" + canonicalDigest([operationRef, part.revisionId])) &&
        manifest.recordType === "package-manifest" && validatePackageManifestRecord(manifest).valid &&
        manifest.basis === "intake-observed" && manifest.sourceId === source.subjectId &&
        ["unknown", "public"].includes(manifest.disclosure.classification) && !manifest.disclosure.restrictions);
      const manifestRevisionId = manifest.revisionId;
      manifests.push({ manifestId: manifest.manifestId, manifestRevisionId, sha256: part.sha256 });
      for (const component of manifest.components) {
        check(component.sourceId === manifest.sourceId && component.entryKey === `file-${entries.length + 1}`);
        if (component.presence === "present") {
          check(component.basis === "observed" && /^byteLength=(0|[1-9]\d*)$/.test(component.relationship ?? "") &&
            component.fingerprints?.some(fp => fp.algorithm === "sha-256"));
        }
        entries.push({ manifestRevisionId, entryKey: component.entryKey, presence: component.presence });
      }
    }

    const seen = new Set<FindingId>();
    for (const [i, part] of parts.entries()) {
      const manifest = part.record;
      check(manifest.recordType === "package-manifest");
      const components = new Map(manifest.components.map(c => [c.entryKey, c]));
      for await (const found of publicFindings(reader, through, row, manifest, i)) {
        const record = found.record;
        check(record.recordType === "finding" && validateFindingRecord(record).valid && !seen.has(record.findingId));
        seen.add(record.findingId);
        if (pending.has(found.sequence)) {
          consume(pending, found);
        } else {
          check(found.sequence > row.sequence);
          const { rows: release } = await effects(reader, found);
          consume(release, found);
          check(release.size === 0);
        }
        findings.push(admissionFinding(record, {
          part: manifest, scanner: disposition.scannerVersion, components, total: entries.length,
        }));
      }
    }
    check(pending.size === 0);
    return { intakeId: disposition.intakeId, intakeRevisionId: disposition.revisionId, operationRef,
      disposition: disposition.status.intakeDisposition, manifests, entries, findings };
  } catch (error) {
    throw new PersistenceError(error instanceof PersistenceError ? error.code : "incomplete", "Cannot verify public intake");
  }
}
