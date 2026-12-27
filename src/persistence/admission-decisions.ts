/** Internal decision checks for admission-operations. Not re-exported by index.ts. */
import type { AdmissionCurrent } from "../admission/current.js";
import { checkAdmissionDecision } from "../admission/gates.js";
import { readAdmissionIntake, type AdmissionIntake } from "../admission/intake.js";
import {
  type AdmissionDecisionRecord, type AdmissionPolicyRecord, type ArchiveCandidateRecord,
  type IncompleteCoverage,
} from "../contracts/canonical/admission.js";
import {
  checkPrivateAdmissionReplay, inspectPrivateAdmissionCoverage, recordPrivateAdmissionEvidence,
  type AdmissionManifestPin, type PrivateFindingGateFacts,
} from "./admission-private.js";
import { admissionReader } from "./admission-store.js";
import { PersistenceError, type RevisionId, type StoreReader, type StoreTransaction } from "./contracts.js";

/** Facts verified in the writer transaction. Public intake is read; private facts are gate facts only. */
export interface VerifiedDecisionFacts {
  readonly policy: AdmissionPolicyRecord;
  readonly candidate: ArchiveCandidateRecord;
  readonly prior?: AdmissionDecisionRecord;
  readonly intake?: AdmissionIntake;
  readonly privateFacts?: PrivateFindingGateFacts;
}

/** Outcomes that create archive records. This operation does not construct those effects yet. */
export function createsArchiveEffect(decision: AdmissionDecisionRecord): boolean {
  const { disposition } = decision;
  const outcome = disposition.outcome === "superseded" ? disposition.replacement.outcome : disposition.outcome;
  return outcome === "core" || outcome === "registry" || outcome === "both" || outcome === "partial";
}

function manifestPins(intake: AdmissionIntake): AdmissionManifestPin[] {
  return intake.manifests.map(part => ({ manifestId: part.manifestId, manifestRevisionId: part.manifestRevisionId }));
}

/** Read and verify every fact a decision depends on, inside the writer transaction. */
export async function verifyDecisionFacts(
  tx: StoreTransaction,
  state: AdmissionCurrent,
  decision: AdmissionDecisionRecord,
  privateIncompleteCoverage: readonly IncompleteCoverage[],
): Promise<VerifiedDecisionFacts> {
  const { collectionId } = decision;
  const policy = state.requirePolicy(collectionId, decision.policy);
  const candidate = state.requireCandidate(collectionId, decision.candidate);
  const prior = state.checkPriorDecision(collectionId, candidate.candidateId, decision.prior);
  let intake: AdmissionIntake | undefined;
  let privateFacts: PrivateFindingGateFacts | undefined;
  if (candidate.intake) {
    intake = await readAdmissionIntake(tx, candidate.intake.intakeRevisionId);
    if (intake.intakeId !== candidate.intake.intakeId) {
      throw new PersistenceError("incomplete", "Pinned intake does not match its candidate");
    }
    privateFacts = await inspectPrivateAdmissionCoverage(tx, intake.operationRef, manifestPins(intake));
  }
  const result = checkAdmissionDecision({
    decision, policy, candidate, intake, privateFacts, privateIncompleteCoverage, prior,
  });
  if (!result.ok) throw new PersistenceError("invalid-record", "Admission decision did not pass its gates");
  return Object.freeze({ policy, candidate, prior, intake, privateFacts });
}

/** Save the private citations and exceptions for a decision that pins an intake. */
export async function appendDecisionEvidence(
  tx: StoreTransaction,
  rows: readonly { readonly revisionId: RevisionId }[],
  facts: VerifiedDecisionFacts,
  privateIncompleteCoverage: readonly IncompleteCoverage[],
): Promise<void> {
  if (!facts.intake || rows.length !== 1) return;
  await recordPrivateAdmissionEvidence(tx, rows[0].revisionId, facts.intake.operationRef,
    manifestPins(facts.intake), privateIncompleteCoverage);
}

/** Replays compare the stored private input before any later state is consulted. */
export async function checkDecisionReplay(
  reader: StoreReader,
  decisionRevisionId: RevisionId,
  privateIncompleteCoverage: readonly IncompleteCoverage[],
): Promise<void> {
  const row = await admissionReader(reader).revision(decisionRevisionId);
  if (row?.record.recordType !== "admission-decision") {
    throw new PersistenceError("integrity", "Stored decision is missing");
  }
  const candidate = (await admissionReader(reader).revision(row.record.candidate.candidateRevisionId))?.record;
  if (candidate?.recordType !== "archive-candidate" || !candidate.intake) return;
  await checkPrivateAdmissionReplay(reader as StoreTransaction, decisionRevisionId, privateIncompleteCoverage);
}
