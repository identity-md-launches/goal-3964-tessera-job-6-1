/** Internal writer for authorized admission services. */
import type { AdmissionRecord } from "../contracts/canonical/admission.js";
import { admissionRow } from "./admission-archive.js";
import {
  admissionPreviousRevisionOf, admissionReader, admissionSubjectIdOf, appendAdmissionRecords, type AdmissionRevision,
} from "./admission-store.js";
import {
  ADMISSION_ACTIONS, COLLECTION_ID_PATTERN, HISTORY_EVENT_TYPE, OPERATION_REF_PATTERN, PersistenceError,
  type AdmissionAction, type Authorizer, type CollectionId, type OperationReceipt, type OperationResult,
  type OperationsOptions, type RevisionRef, type Store, type StoreReader, type StoreTransaction,
} from "./contracts.js";
import { claimIntake, intakeClaim, settleIntake } from "./intake-state.js";
import { canonicalDigest, canonicalize } from "./jcs.js";
import { checkWriteRequest, measureCanonicalBytes, resolveLimits } from "./limits.js";
import { requestDigest, verifyStoredOperation } from "./operations.js";

interface AdmissionContext<Request> {
  readonly operationRef: string;
  readonly action: AdmissionAction;
  readonly collectionId: CollectionId;
  readonly actorId: OperationReceipt["actorId"];
  readonly capabilityId: OperationReceipt["capabilityId"];
  readonly at: string;
  readonly request: Readonly<Request>;
}

interface AdmissionAppend {
  readonly records: readonly AdmissionRecord[];
  /** Save private evidence for the freshly appended records, before their receipt exists. */
  readonly appendPrivate?: (tx: StoreTransaction, rows: readonly AdmissionRevision[]) => Promise<void>;
}

export interface AdmissionLedgerOptions<Request> {
  readonly store: Store;
  readonly authorizer: Authorizer;
  readonly actor: unknown;
  readonly capability: unknown;
  readonly action: AdmissionAction;
  readonly collectionId: CollectionId;
  readonly operationRef: string;
  readonly request: Request;
  readonly clock?: OperationsOptions["clock"];
  readonly limits?: OperationsOptions["limits"];
  /** Check current policy, candidate, prior decision, verified intake and access here. */
  readonly validateFresh: (tx: StoreTransaction, context: AdmissionContext<Request>) => Promise<AdmissionAppend>;
  /** Optional additional checks of committed private state. May receive a read-only snapshot. */
  readonly verifyReplay?: (reader: StoreReader, context: AdmissionContext<Request>, receipt: OperationReceipt) => Promise<void>;
}

type Applied = Extract<OperationResult, { status: "succeeded" }>;

function freezeJson(value: unknown): void {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
}

function reused(): PersistenceError {
  return new PersistenceError("operation-ref-reused", "Reference belongs to a different request");
}

function incomplete(): PersistenceError {
  return new PersistenceError("incomplete", "Stored admission operation has incomplete effects");
}

// Archives preserve the verified public operation, but never its private claim.
// The first revision is the caller's record. Any archive records that follow
// are derived effects already covered by verifyStoredOperation.
async function verifyPublicReplay(
  reader: StoreReader, current: AdmissionContext<unknown>, receipt: OperationReceipt,
): Promise<void> {
  const { operationRef, capabilityId, collectionId, request } = current;
  if (receipt.capabilityId !== capabilityId || receipt.operationRef !== operationRef) throw reused();
  const first = receipt.revisions[0];
  const row = await admissionReader(reader).revision(first.revisionId);
  if (!row || row.operationRef !== operationRef || row.sequence !== receipt.events.first) throw incomplete();
  if (!admissionRow(row) || row.record.collectionId !== collectionId) throw reused();
  const { record } = row;
  if (record.recordType === "core-archive-record" || record.recordType === "registry-archive-record") throw reused();

  const decision = record.recordType === "admission-decision";
  const kind = decision ? (record.disposition.outcome === "withdrawn" ? "withdraw" : "decide") : record.recordType;
  for (const effect of receipt.revisions.slice(1)) {
    const type: string = effect.recordType;
    if (!decision || (type !== "core-archive-record" && type !== "registry-archive-record")) throw reused();
  }
  const action = decision ? record.authority.action
    : record.recordType === "access-determination" ? "access.determine"
    : record.recordType === "archive-candidate" ? "admission.submit"
    : record.recordType === "admission-reassessment" ? record.requestedBy.action : "admission.decide";
  if (action !== current.action) throw reused();

  // Compare the entire service envelope, including the method and any extra
  // fields. Only a decision may supply private coverage. Check public changes
  // first so an altered record still conflicts even with private input.
  const data = (request as { request?: { privateIncompleteCoverage?: unknown } } | null)?.request;
  const coverage = decision ? data?.privateIncompleteCoverage : undefined;
  const expected = { operationRef, record, ...(coverage === undefined ? {} : { privateIncompleteCoverage: coverage }) };
  if (canonicalize(request) !== canonicalize({ kind, request: expected })) throw reused();
  if (coverage !== undefined && (!Array.isArray(coverage) || coverage.length !== 0)) throw incomplete();
}

/**
 * Run one admission operation. The service supplies trusted validation callbacks
 * and binds all caller-controlled inputs that can affect their result in request.
 * Public status is available through createOperations(...).status(operationRef).
 */
export async function runAdmission<Request>(options: AdmissionLedgerOptions<Request>): Promise<OperationResult> {
  const {
    store, authorizer, actor, capability, action, collectionId, operationRef, validateFresh, verifyReplay,
    clock = () => new Date().toISOString(),
  } = options;
  let ref: string | null = null;
  try {
    if (typeof operationRef !== "string" || !OPERATION_REF_PATTERN.test(operationRef)) {
      throw new PersistenceError("invalid-request", "Invalid operation reference");
    }
    ref = operationRef;
    if (!ADMISSION_ACTIONS.includes(action) || typeof collectionId !== "string" || !COLLECTION_ID_PATTERN.test(collectionId)) {
      throw new PersistenceError("invalid-request", "Invalid admission scope");
    }
    const limits = resolveLimits(options.limits);
    const input = options.request;
    if (measureCanonicalBytes(input, limits.maxRequestBytes, limits.maxDepth) > limits.maxRequestBytes) {
      throw new PersistenceError("limit-exceeded", "Admission request exceeds the byte limit");
    }
    const request: Request = JSON.parse(canonicalize(input));
    freezeJson(request);

    function authorize(at: string) {
      const decision = authorizer.authorize({ actor, capability, action, collectionId, targets: [], at });
      if (!decision.allowed) throw new PersistenceError("denied", "Admission operation denied");
      return decision;
    }

    const { actorId, capabilityId } = authorize(clock());
    const requestDigestPrivate = canonicalDigest({
      domain: "admission", actorId, action, collectionId, operationRef, request,
    });

    function context(): AdmissionContext<Request> {
      const at = clock();
      const current = authorize(at);
      if (current.actorId !== actorId || current.capabilityId !== capabilityId) {
        throw new PersistenceError("denied", "Admission identity changed");
      }
      return Object.freeze({ operationRef, action, collectionId, actorId, capabilityId, at, request });
    }

    async function replay(reader: StoreReader, current: AdmissionContext<Request>): Promise<Applied | null> {
      const entry = await reader.operation(operationRef);
      if (!entry) return null;
      if (entry.actorId !== actorId) throw reused();
      const claim = await intakeClaim(reader, operationRef);
      if (claim && claim.requestDigest !== requestDigestPrivate) throw reused();
      const receipt = await verifyStoredOperation(reader, entry);
      freezeJson(receipt);
      if (claim) {
        if (claim.settledAt === null || claim.receiptDigest !== canonicalDigest(receipt)) throw incomplete();
        await verifyReplay?.(reader, current, receipt);
      } else {
        await verifyPublicReplay(reader, current, receipt);
      }
      return { status: "succeeded", operationRef, replayed: true, receipt };
    }

    let completed = false;
    try {
      return await store.transact(async tx => {
        completed = false;
        const current = context();
        const prior = await replay(tx, current);
        if (prior) {
          completed = true;
          return prior;
        }

        const claimInput = { operationRef, requestDigest: requestDigestPrivate, at: current.at };
        if ((await claimIntake(tx, claimInput)).outcome !== "claimed") throw incomplete();
        const plan = await validateFresh(tx, current);
        // Preflight output before deriving heads or canonicalizing the records.
        checkWriteRequest({ records: plan.records }, limits);
        const records: readonly AdmissionRecord[] = JSON.parse(canonicalize(plan.records));
        const expectedHeads = Object.fromEntries(records.map(record =>
          [admissionSubjectIdOf(record), admissionPreviousRevisionOf(record)]));
        const type = records.every(record => admissionPreviousRevisionOf(record) === null)
          ? "records.create" : "records.revise";
        if (!records.length || records.some(record => record.collectionId !== collectionId
          || (type === "records.revise" && admissionPreviousRevisionOf(record) === null))) {
          throw new PersistenceError("invalid-record", "Invalid admission records for operation");
        }
        const publicRequest = { operationRef, type, records, expectedHeads } as const;
        checkWriteRequest(publicRequest, limits);

        const counts = await tx.counts();
        const rows = await appendAdmissionRecords(tx, operationRef, records);
        freezeJson(rows);
        await plan.appendPrivate?.(tx, rows);
        // The generic write port stays closed to admission records. The ledger
        // uses the same wire fields, with the admission type supplied by the row.
        const revisions = rows.map(({ recordType, subjectId, revisionId, previousRevisionId }) =>
          ({ recordType, subjectId, revisionId, previousRevisionId })) as unknown as readonly RevisionRef[];
        const events = { first: counts.events + 1, last: counts.events + rows.length };
        const receipt: OperationReceipt = {
          operationRef, type, actorId, capabilityId, committedAt: current.at,
          requestDigest: requestDigest(actorId, { ...publicRequest, records: rows.map(row => row.record) }),
          revisions, events,
        };
        await tx.appendEvents(revisions.map((target, i) => ({
          sequence: events.first + i, target, operationRef, actorId, capabilityId,
          type: HISTORY_EVENT_TYPE[type], at: current.at, outcome: "succeeded", evidenceRef: null,
        })));
        await tx.appendOperation({ ...receipt, sequence: counts.operations + 1 });
        await settleIntake(tx, { ...claimInput, receiptDigest: canonicalDigest(receipt) });
        completed = true;
        return { status: "succeeded", operationRef, replayed: false, receipt };
      });
    } catch (error) {
      // The callback finished but the caller may have lost the COMMIT reply.
      if (completed) {
        const recovered = await store.read(reader => replay(reader, context()));
        if (recovered) return recovered;
      }
      throw error;
    }
  } catch (cause) {
    // Callbacks and backends may have seen sealed inputs. Return only the code.
    const error = new PersistenceError(cause instanceof PersistenceError ? cause.code : "internal", "Admission operation failed");
    return { status: error.status, operationRef: ref, error: error.toInfo() };
  }
}
