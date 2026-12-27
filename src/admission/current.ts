/** Internal, snapshot-local admission state shared by transactions and public reads. */
import {
  sameArtifactScope, type AccessDeterminationRecord, type AdmissionDecisionRecord,
  type AdmissionPolicyRecord, type ArchiveCandidateRecord, type ArtifactScope,
  type CandidatePin, type DecisionPin, type DeterminationPin, type PolicyUse,
} from "../contracts/canonical/admission.js";
import { checkAdmissionRow, type AdmissionReader } from "../persistence/admission-store.js";
import { PersistenceError, type StoreReader } from "../persistence/contracts.js";

type Reader = Pick<AdmissionReader, "listRevisions"> & Partial<Pick<StoreReader, "counts">>;

// Bucket by pinned revisions and members. The canonical comparator below
// decides equality, including the complete-intake counts and digest.
function bucket(scope: ArtifactScope): string {
  if (scope.kind === "complete-intake") return scope.intake.intakeRevisionId;
  return JSON.stringify(scope.manifests.map(part =>
    JSON.stringify([part.manifestRevisionId, [...part.entryKeys].sort()])).sort());
}

function stale(): never {
  throw new PersistenceError("stale-revision", "Admission reference does not match current state");
}

function inconsistent(): never {
  throw new PersistenceError("integrity", "Inconsistent admission history");
}

/**
 * Build once per read or authorized write, before appending. Never cache
 * across transactions. Supply the trusted operation clock for scheduled
 * policies. Among effective publications the last ledger row wins.
 */
export async function readAdmissionCurrent(reader: Reader, asOf: string | number = Date.now()) {
  const now = typeof asOf === "number" ? asOf : Date.parse(asOf);
  if (!Number.isFinite(now)) throw new PersistenceError("invalid-request", "Invalid policy evaluation time");

  const policies = new Map<string, AdmissionPolicyRecord>();
  const policyHeads = new Map<string, Pick<AdmissionPolicyRecord, "collectionId" | "revisionId">>();
  const candidates = new Map<string, ArchiveCandidateRecord>();
  const decisions = new Map<string, AdmissionDecisionRecord>();
  const access = new Map<string, Map<string, AccessDeterminationRecord[]>>();

  function latestAccess(collectionId: string, scope: ArtifactScope): AccessDeterminationRecord | null {
    return access.get(collectionId)?.get(bucket(scope))?.find(d => sameArtifactScope(d.scope, scope)) ?? null;
  }

  function candidateHead(collectionId: string, candidateId: string): ArchiveCandidateRecord | null {
    const candidate = candidates.get(candidateId);
    return candidate?.collectionId === collectionId ? candidate : null;
  }

  function latestDecision(collectionId: string, candidateId: string): AdmissionDecisionRecord | null {
    const decision = decisions.get(candidateId);
    return decision?.collectionId === collectionId ? decision : null;
  }

  function currentPolicy(collectionId: string): AdmissionPolicyRecord | null {
    return policies.get(collectionId) ?? null;
  }

  const total = (await reader.counts?.())?.revisions;
  let after = 0;
  while (total === undefined || after < total) {
    const limit = total === undefined ? 64 : Math.min(64, total - after);
    const page = await reader.listRevisions(after, limit);
    if (page.length > limit || (!page.length && total !== undefined)) inconsistent();
    if (!page.length) break;
    for (const row of page) {
      if (row.sequence !== ++after || row.recordType !== row.record.recordType) inconsistent();
      const record = row.record;
      switch (record.recordType) {
        case "admission-policy": {
          checkAdmissionRow(row);
          const { policyId, collectionId, revisionId } = record;
          const previous = policyHeads.get(policyId);
          if (previous?.revisionId !== record.previousRevisionId ||
              (previous && previous.collectionId !== collectionId)) inconsistent();
          policyHeads.set(policyId, { collectionId, revisionId });
          const starts = Date.parse(record.effectiveFrom);
          if (!Number.isFinite(starts)) inconsistent();
          if (starts <= now) policies.set(record.collectionId, record);
          break;
        }
        case "archive-candidate": {
          checkAdmissionRow(row);
          const previous = candidates.get(record.candidateId);
          if (previous?.revisionId !== record.previousRevisionId ||
              (previous && previous.collectionId !== record.collectionId)) inconsistent();
          candidates.set(record.candidateId, record);
          break;
        }
        case "admission-decision": {
          checkAdmissionRow(row);
          const { collectionId, candidate, prior } = record;
          // Check at the point of append. A later candidate revision must
          // neither orphan this decision nor start a fresh decision chain.
          if (candidateHead(collectionId, candidate.candidateId)?.revisionId !== candidate.candidateRevisionId) {
            inconsistent();
          }
          const previous = latestDecision(collectionId, candidate.candidateId);
          if (prior && (!previous || prior.decisionId !== previous.decisionId ||
              prior.decisionRevisionId !== previous.revisionId)) inconsistent();
          decisions.set(candidate.candidateId, record);
          break;
        }
        case "access-determination": {
          checkAdmissionRow(row);
          const { collectionId, scope, previousDetermination: pin } = record;
          const byScope = access.get(collectionId) ?? new Map<string, AccessDeterminationRecord[]>();
          const key = bucket(scope);
          const matches = byScope.get(key) ?? [];
          const index = matches.findIndex(d => sameArtifactScope(d.scope, scope));
          const previous = matches[index];
          if (pin && (!previous || pin.determinationId !== previous.determinationId ||
              pin.determinationRevisionId !== previous.revisionId)) inconsistent();
          matches[index < 0 ? matches.length : index] = record;
          byScope.set(key, matches);
          access.set(collectionId, byScope);
          break;
        }
      }
    }
  }

  function requireCandidate(collectionId: string, pin: CandidatePin): ArchiveCandidateRecord {
    const current = candidateHead(collectionId, pin.candidateId);
    if (!current || current.revisionId !== pin.candidateRevisionId) stale();
    return current;
  }

  function requirePolicy(collectionId: string, pin: PolicyUse): AdmissionPolicyRecord {
    const current = currentPolicy(collectionId);
    if (!current || current.policyId !== pin.policyId || current.revisionId !== pin.policyRevisionId ||
        current.policyVersion !== pin.policyVersion) stale();
    const keys = new Set(current.clauses.map(c => c.clauseKey));
    if (pin.clauseKeys.some(key => !keys.has(key))) {
      throw new PersistenceError("invalid-record", "Unknown admission policy clause");
    }
    return current;
  }

  // Omission is an assertion that this is the first decision/determination.
  function checkPriorDecision(collectionId: string, candidateId: string, pin?: DecisionPin) {
    const current = latestDecision(collectionId, candidateId);
    if (current ? !pin || current.decisionId !== pin.decisionId || current.revisionId !== pin.decisionRevisionId
      : pin !== undefined) stale();
    return current ?? undefined;
  }

  function checkPreviousDetermination(collectionId: string, scope: ArtifactScope, pin?: DeterminationPin) {
    const current = latestAccess(collectionId, scope);
    if (current ? !pin || current.determinationId !== pin.determinationId ||
        current.revisionId !== pin.determinationRevisionId : pin !== undefined) stale();
    return current ?? undefined;
  }

  function requireAllowedAccess(collectionId: string, scope: ArtifactScope, pin: DeterminationPin) {
    const current = checkPreviousDetermination(collectionId, scope, pin);
    if (current?.result !== "allowed") {
      throw new PersistenceError("invalid-record", "Current public download is not allowed for this scope");
    }
    return current;
  }

  return { latestAccess, currentPolicy, candidateHead, latestDecision, requireCandidate, requirePolicy,
    checkPriorDecision, checkPreviousDetermination, requireAllowedAccess };
}

export type AdmissionCurrent = Awaited<ReturnType<typeof readAdmissionCurrent>>;
