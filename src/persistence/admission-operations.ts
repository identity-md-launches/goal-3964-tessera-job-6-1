/** Admission decision operations: decide and withdraw. Each runs in one runAdmission transaction. */
import { types } from "node:util";
import { readAdmissionCurrent } from "../admission/current.js";
import {
  validateAdmissionRecord, type AdmissionDecisionRecord, type IncompleteCoverage,
} from "../contracts/canonical/admission.js";
import { appendDecisionEvidence, archiveEffectsOf, checkDecisionReplay, verifyDecisionFacts } from "./admission-decisions.js";
import { checkPublicAdmissionReferences, checkReplacementAuthority } from "./admission-curation.js";
import { runAdmission } from "./admission-ledger.js";
import { admissionReader } from "./admission-store.js";
import {
  PersistenceError, type OperationResult, type OperationsOptions, type StoreReader, type StoreTransaction,
} from "./contracts.js";
import { createOperations } from "./operations.js";

export interface DecisionRequest {
  readonly operationRef: string;
  readonly record: AdmissionDecisionRecord;
  /** Private coverage exceptions. Stored privately; never in a public record or receipt. */
  readonly privateIncompleteCoverage?: readonly IncompleteCoverage[];
}

type Handler = (actor: unknown, capability: unknown, request: DecisionRequest) => Promise<OperationResult>;

export interface AdmissionOperations {
  /** Curator decision, requires admission.decide. Withdrawn outcomes are not accepted here. */
  readonly decide: Handler;
  /** Submitter withdrawal, requires admission.submit by the candidate's submitter. */
  readonly withdraw: Handler;
  /** Public status of an operation reference. */
  readonly status: ReturnType<typeof createOperations>["status"];
}

const KEYS = new Set(["operationRef", "record", "privateIncompleteCoverage"]);

function valid(condition: unknown): asserts condition {
  if (!condition) throw new PersistenceError("invalid-record", "Invalid admission decision");
}

function authorized(condition: unknown): asserts condition {
  if (!condition) throw new PersistenceError("denied", "Admission authority required");
}

async function checkDecisionAssignments(
  tx: StoreTransaction, decision: AdmissionDecisionRecord, actorId: string,
): Promise<void> {
  checkReplacementAuthority(decision.recusals, actorId);
  const reader = admissionReader(tx);
  // A decision cannot silently drop or override an assignment in a cited review.
  for (const pin of decision.reviews) {
    const review = (await reader.revision(pin.reviewRevisionId))?.record;
    valid(review?.recordType === "admission-review" && review.reviewId === pin.reviewId
      && review.collectionId === decision.collectionId
      && review.candidate.candidateId === decision.candidate.candidateId
      && review.candidate.candidateRevisionId === decision.candidate.candidateRevisionId
      && review.policy.policyId === decision.policy.policyId
      && review.policy.policyRevisionId === decision.policy.policyRevisionId
      && review.policy.policyVersion === decision.policy.policyVersion);
    checkReplacementAuthority(review.recusals, actorId);
  }
}

// Only read routing fields before the ledger bounds and snapshots the request.
function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || types.isProxy(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor?.enumerable ? descriptor.value : undefined;
}

export function createAdmissionOperations(
  options: Pick<OperationsOptions, "store" | "authorizer" | "limits" | "clock">,
): AdmissionOperations {
  const { store, authorizer, limits, clock } = options;

  function handler(kind: "decide" | "withdraw"): Handler {
    const action = kind === "decide" ? "admission.decide" : "admission.submit";
    return (actor, capability, request) => {
      const input = field(request, "record");
      return runAdmission({
        store, authorizer, limits, clock, actor, capability, action,
        operationRef: field(request, "operationRef") as string,
        collectionId: field(input, "collectionId") as string,
        request: { kind, request },
        verifyReplay: (reader: StoreReader, context, receipt) => {
          const data = context.request.request as DecisionRequest;
          const row = receipt.revisions.find(r => (r.recordType as string) === "admission-decision");
          if (!row) throw new PersistenceError("integrity", "Stored decision is missing");
          return checkDecisionReplay(reader, row.revisionId, data.privateIncompleteCoverage ?? []);
        },
        async validateFresh(tx: StoreTransaction, context) {
          const data = context.request.request as DecisionRequest;
          valid(Object.keys(data).every(key => KEYS.has(key)) && data.operationRef === context.operationRef);
          const parsed = validateAdmissionRecord(data.record);
          valid(parsed.valid && parsed.value.recordType === "admission-decision"
            && parsed.value.collectionId === context.collectionId);
          const decision = parsed.value as AdmissionDecisionRecord;
          const isWithdrawal = decision.disposition.outcome === "withdrawn";
          valid(isWithdrawal === (kind === "withdraw"));
          valid(!("superseded" === decision.disposition.outcome && decision.prior === undefined));

          const state = await readAdmissionCurrent(tx, context.at);
          if (kind === "decide") {
            const by = decision.authority;
            authorized(by.actorId === context.actorId && by.capabilityId === context.capabilityId
              && by.action === "admission.decide");
            await checkDecisionAssignments(tx, decision, context.actorId);
          } else {
            const by = decision.authority;
            authorized(by.actorId === context.actorId && by.capabilityId === context.capabilityId
              && by.action === "admission.submit");
            const candidate = state.requireCandidate(context.collectionId, decision.candidate);
            authorized(candidate.submittedBy.actorId === context.actorId);
          }

          const facts = await verifyDecisionFacts(tx, state, decision, data.privateIncompleteCoverage ?? []);
          const archives = archiveEffectsOf(decision, facts.candidate, context.at);
          // Archive pins name revisions this operation creates, so they are local references.
          await checkPublicAdmissionReferences(tx, [decision, ...archives], context.operationRef);

          return {
            records: [decision, ...archives],
            appendPrivate: async (writer, rows) => {
              await appendDecisionEvidence(writer, rows, facts, data.privateIncompleteCoverage ?? []);
            },
          };
        },
      });
    };
  }

  return Object.freeze({
    decide: handler("decide"),
    withdraw: handler("withdraw"),
    status: createOperations({ store, authorizer, limits, clock }).status,
  });
}
