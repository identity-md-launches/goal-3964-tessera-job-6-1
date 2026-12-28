/**
 * Public admission views: search over the admission ledger and archive record reads.
 *
 * Every read runs in one store snapshot and touches only public revisions. Sealed
 * evidence lives in the private intake state and is never reachable from here, so no
 * sealed content, identifier or count can appear in a view. A Core archive record shows
 * its historical access pin separately from `latestAccess`, the current determination
 * for the same scope. A pin never implies a right to publish.
 */
import {
  ADMISSION_RECORD_TYPES, effectiveDisposition, type AdmissionRecord, type CoreArchiveRecord,
  type RegistryArchiveRecord,
} from "../contracts/canonical/admission.js";
import { discover } from "../persistence/discovery.js";
import { isAdmissionType, type StoreRow } from "../persistence/admission-store.js";
import {
  MAX_DISCOVERY_PAGE, PersistenceError, type DiscoveryLink, type Store, type StoreReader,
} from "../persistence/contracts.js";
import { readAdmissionCurrent, type AdmissionCurrent } from "./current.js";
import { readAdmissionIntake } from "./intake.js";

/** Record types a public search may return: every admission type plus intake dispositions. */
export const SEARCH_RECORD_TYPES: readonly string[] = Object.freeze([...ADMISSION_RECORD_TYPES, "intake-disposition"]);
const SEARCH_TYPES = new Set<string>(SEARCH_RECORD_TYPES);
const DEFAULT_LIMIT = 25;
const CURSOR_PATTERN = /^seq:(0|[1-9]\d*)$/;

export interface AdmissionFreshness {
  /** Ledger revisions covered by this read. */
  readonly indexedThrough: number;
  /** The trusted evaluation time for scheduled policies. */
  readonly asOf: string;
}

export interface AccessStatus {
  readonly determinationId: string;
  readonly revisionId: string;
  readonly result: string;
}

export interface AdmissionSearchOptions {
  readonly recordType?: string;
  readonly limit?: number;
  /** Opaque cursor from a previous page. */
  readonly cursor?: string;
  readonly asOf?: string;
}

export interface AdmissionSearchItem {
  readonly recordType: string;
  readonly subjectId: string;
  readonly revisionId: string;
  readonly sequence: number;
  readonly collectionId?: string;
  readonly outcome?: string;
  readonly archiveClass?: "core" | "registry";
  /** For access determinations: whether this revision is the current one for its scope. */
  readonly current?: boolean;
  /** For Core archive records: the historical access pin, never a current right. */
  readonly historicalAccessPin?: { readonly determinationRevisionId: string };
  /** For Core archive records: the current determination for the same scope, or null. */
  readonly latestAccess?: AccessStatus | null;
}

export interface AdmissionSearchPage {
  readonly items: readonly AdmissionSearchItem[];
  readonly nextCursor: string | null;
  readonly freshness: AdmissionFreshness;
}

export interface ArchiveRecordOptions {
  readonly limit?: number;
  /** Opaque cursor for the linked-history page. */
  readonly cursor?: string;
  readonly asOf?: string;
}

export interface ArchiveRecordView {
  readonly archiveRecordId: string;
  readonly archiveClass: "core" | "registry";
  readonly revisionId: string;
  readonly sequence: number;
  readonly collectionId: string;
  readonly decision: { readonly decisionRevisionId: string; readonly outcome: string } | null;
  /** Core only: the access determination pinned when the archive record was written. */
  readonly historicalAccessPin: { readonly determinationRevisionId: string } | null;
  /** Core only: the current determination for the same scope, separate from the pin. */
  readonly latestAccess: AccessStatus | null;
  /** Core only: whether the pinned intake verifies from public evidence. */
  readonly intake: { readonly intakeRevisionId: string; readonly verified: boolean } | null;
  readonly links: { readonly items: readonly DiscoveryLink[]; readonly nextCursor: string | null };
  readonly freshness: AdmissionFreshness & { readonly updatedAt: string | null };
}

function invalid(message: string): never {
  throw new PersistenceError("invalid-request", message);
}

function limitOf(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > MAX_DISCOVERY_PAGE) invalid("Invalid page limit");
  return value;
}

function asOfOf(value: string | undefined): string {
  const time = value ?? new Date().toISOString();
  if (typeof time !== "string" || !Number.isFinite(Date.parse(time))) invalid("Invalid evaluation time");
  return time;
}

function sequenceOf(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const match = CURSOR_PATTERN.exec(cursor);
  if (!match) invalid("Invalid cursor");
  return Number(match[1]);
}

function statusOf(record: { determinationId: string; revisionId: string; result: string } | null | undefined): AccessStatus | null {
  return record ? { determinationId: record.determinationId, revisionId: record.revisionId, result: record.result } : null;
}

function asAdmission(row: StoreRow): AdmissionRecord {
  return row.record as unknown as AdmissionRecord;
}

function describe(row: StoreRow, current: AdmissionCurrent): AdmissionSearchItem {
  const base = { recordType: row.recordType, subjectId: row.subjectId, revisionId: row.revisionId, sequence: row.sequence };
  if (!isAdmissionType(row.recordType)) return base;
  const record = asAdmission(row);
  switch (record.recordType) {
    case "access-determination": {
      const latest = current.latestAccess(record.collectionId, record.scope);
      return { ...base, collectionId: record.collectionId, current: latest?.revisionId === record.revisionId };
    }
    case "core-archive-record":
      return {
        ...base, collectionId: record.collectionId, archiveClass: "core",
        historicalAccessPin: { determinationRevisionId: record.access.determinationRevisionId },
        latestAccess: statusOf(current.latestAccess(record.collectionId, record.scope)),
      };
    case "registry-archive-record":
      return { ...base, collectionId: record.collectionId, archiveClass: "registry" };
    case "admission-decision":
      return { ...base, collectionId: record.collectionId, outcome: effectiveDisposition(record).outcome };
    default:
      return "collectionId" in record ? { ...base, collectionId: record.collectionId } : base;
  }
}

/**
 * Public search over admission revisions in ledger order, one snapshot per page.
 * Pass `nextCursor` back as `cursor` to continue.
 */
export async function searchAdmission(store: Store, options: AdmissionSearchOptions = {}): Promise<AdmissionSearchPage> {
  const limit = limitOf(options.limit, DEFAULT_LIMIT);
  const after = sequenceOf(options.cursor);
  if (options.recordType !== undefined && !SEARCH_TYPES.has(options.recordType)) invalid("Unknown record type");
  const asOf = asOfOf(options.asOf);
  return await store.read(async (reader: StoreReader) => {
    const { revisions: indexedThrough } = await reader.counts();
    const current = await readAdmissionCurrent(reader, asOf);
    const items: AdmissionSearchItem[] = [];
    const freshness = { indexedThrough, asOf };
    let position = after;
    while (position < indexedThrough) {
      const rows = await reader.listRevisions(position, Math.min(MAX_DISCOVERY_PAGE, indexedThrough - position));
      if (!rows.length) break;
      for (const row of rows) {
        position = row.sequence;
        if (!SEARCH_TYPES.has(row.recordType) || (options.recordType !== undefined && row.recordType !== options.recordType)) continue;
        // Only another match warrants a cursor. Resume before that match.
        if (items.length === limit) {
          return { items, nextCursor: `seq:${items[limit - 1]!.sequence}`, freshness };
        }
        items.push(describe(row, current));
      }
    }
    return { items, nextCursor: null, freshness };
  });
}

/**
 * One public archive record with its decision, its historical pin, the current access for
 * the same scope, intake verification and a page of inbound links. Null when the id is
 * absent or is not an archive record.
 */
export async function getArchiveRecord(store: Store, archiveRecordId: string,
  options: ArchiveRecordOptions = {}): Promise<ArchiveRecordView | null> {
  if (typeof archiveRecordId !== "string" || !archiveRecordId) invalid("Invalid archive record id");
  const limit = limitOf(options.limit, DEFAULT_LIMIT);
  const asOf = asOfOf(options.asOf);
  return await store.read(async (reader: StoreReader) => {
    const head = await reader.head(archiveRecordId);
    if (!head) return null;
    const row = await reader.revision(head.revisionId);
    if (!row || !isAdmissionType(row.recordType)) return null;
    const record = asAdmission(row);
    if (record.recordType !== "core-archive-record" && record.recordType !== "registry-archive-record") return null;
    const { revisions: indexedThrough } = await reader.counts();
    const current = await readAdmissionCurrent(reader, asOf);
    const decisionRow = await reader.revision(record.decision.decisionRevisionId);
    const decisionRecord = decisionRow ? asAdmission(decisionRow) : undefined;
    const decision = decisionRow && decisionRecord?.recordType === "admission-decision"
      ? { decisionRevisionId: decisionRow.revisionId, outcome: effectiveDisposition(decisionRecord).outcome }
      : null;

    const core = record.recordType === "core-archive-record" ? record as CoreArchiveRecord : undefined;
    const registry = record.recordType === "registry-archive-record" ? record as RegistryArchiveRecord : undefined;
    let intake: ArchiveRecordView["intake"] = null;
    let historicalAccessPin: ArchiveRecordView["historicalAccessPin"] = null;
    let latestAccess: AccessStatus | null = null;
    if (core) {
      historicalAccessPin = { determinationRevisionId: core.access.determinationRevisionId };
      latestAccess = statusOf(current.latestAccess(core.collectionId, core.scope));
      const intakeRevisionId = core.intake.intakeRevisionId;
      let verified = false;
      try {
        verified = (await readAdmissionIntake(reader, intakeRevisionId)).intakeRevisionId === intakeRevisionId;
      } catch {
        verified = false;
      }
      intake = { intakeRevisionId, verified };
    }

    const page = await discover(reader, {
      kind: "inbound", targetKind: "subject", id: archiveRecordId, limit,
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    });
    const links = page.items.filter((link): link is DiscoveryLink => "ordinal" in link);
    return {
      archiveRecordId,
      archiveClass: core ? "core" : "registry",
      revisionId: row.revisionId,
      sequence: row.sequence,
      collectionId: (core ?? registry)!.collectionId,
      decision,
      historicalAccessPin,
      latestAccess,
      intake,
      links: { items: links, nextCursor: page.nextCursor },
      freshness: { indexedThrough, asOf, updatedAt: page.index.updatedAt },
    };
  });
}
