/** Internal decision checks for admission-operations. Not re-exported by index.ts. */
import type { AdmissionCurrent } from "../admission/current.js";
import { checkAdmissionDecision } from "../admission/gates.js";
import { readAdmissionIntake, type AdmissionIntake } from "../admission/intake.js";
import {
  type AdmissionDecisionRecord, type AdmissionPolicyRecord, type AdmissionRecord, type ArchiveCandidateRecord,
  type IncompleteCoverage, parseAdmissionRecord,
} from "../contracts/canonical/admission.js";
import { reassessesPrior } from "./admission-archive.js";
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

/** Outcomes that create archive records. */
export function createsArchiveEffect(decision: AdmissionDecisionRecord): boolean {
  const { disposition } = decision;
  const outcome = disposition.outcome === "superseded" ? disposition.replacement.outcome : disposition.outcome;
  return outcome === "core" || outcome === "registry" || outcome === "both" || outcome === "partial";
}

function manifestPins(intake: AdmissionIntake): AdmissionManifestPin[] {
  return intake.manifests.map(part => ({ manifestId: part.manifestId, manifestRevisionId: part.manifestRevisionId }));
}

/** Call after checking that the prior is current. A request opened for an earlier decision is stale. */
async function checkReassessment(tx: StoreTransaction, { collectionId, candidate, prior }: AdmissionDecisionRecord,
  current: AdmissionDecisionRecord | undefined) {
  if (!prior?.reassessment) return;
  const request = (await admissionReader(tx).revision(prior.reassessment.reassessmentRevisionId))?.record;
  if (request?.recordType !== "admission-reassessment" || request.collectionId !== collectionId
    || request.reassessmentId !== prior.reassessment.reassessmentId
    || request.candidate.candidateId !== candidate.candidateId) {
    throw new PersistenceError("invalid-record", "Cited reassessment does not match this decision");
  }
  if (!reassessesPrior(current, request)) {
    throw new PersistenceError("stale-revision", "Cited reassessment does not concern the current prior decision");
  }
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
  await checkReassessment(tx, decision, prior);
  let intake: AdmissionIntake | undefined;
  let privateFacts: PrivateFindingGateFacts | undefined;
  if (candidate.intake) {
    intake = await readAdmissionIntake(tx, candidate.intake.intakeRevisionId);
    if (intake.intakeId !== candidate.intake.intakeId) {
      throw new PersistenceError("incomplete", "Pinned intake does not match its candidate");
    }
    privateFacts = await inspectPrivateAdmissionCoverage(tx, intake.operationRef, manifestPins(intake));
  }
  // The gate needs the latest determination for the exact core scope, never an older allowance.
  const body = (decision.disposition.outcome === "superseded" ? decision.disposition.replacement : decision.disposition) as
    { readonly core?: { readonly scope: Parameters<AdmissionCurrent["latestAccess"]>[1];
      readonly access: Parameters<AdmissionCurrent["checkPreviousDetermination"]>[2] } };
  // A pinned allowance that is no longer current is a stale revision, whatever its result was.
  if (body.core) state.checkPreviousDetermination(collectionId, body.core.scope, body.core.access);
  const access = body.core ? state.latestAccess(collectionId, body.core.scope) ?? undefined : undefined;
  const result = checkAdmissionDecision({
    decision, policy, candidate, intake, privateFacts, privateIncompleteCoverage, prior, access,
  });
  if (!result.ok) throw new PersistenceError("invalid-record", "Admission decision did not pass its gates");
  return Object.freeze({ policy, candidate, prior, intake, privateFacts });
}

/** Save the private citations and exceptions for a decision that pins an intake. */
export async function appendDecisionEvidence(
  tx: StoreTransaction,
  rows: readonly { readonly revisionId: RevisionId; readonly recordType?: string }[],
  facts: VerifiedDecisionFacts,
  privateIncompleteCoverage: readonly IncompleteCoverage[],
): Promise<void> {
  // Archive rows may accompany the decision; the private citations belong to the decision row only.
  const decision = rows.find(row => row.recordType === "admission-decision");
  if (!facts.intake || !decision) return;
  await recordPrivateAdmissionEvidence(tx, decision.revisionId, facts.intake.operationRef,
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

const CORE_DOES_NOT_IMPLY = ["rights", "authenticity", "integrity", "safety", "preservation", "retrievability"];
const REGISTRY_DOES_NOT_IMPLY = ["file-possession", "file-availability", "rights", "authenticity", "integrity", "safety"];

interface ArchiveBody {
  readonly outcome: string;
  readonly core?: { readonly archiveRecord: { archiveRecordId: string; archiveRecordRevisionId: string };
    readonly intake: unknown; readonly scope: unknown; readonly access: unknown; readonly publicDownload: unknown;
    readonly incompleteCoverage: unknown };
  readonly registry?: { readonly archiveRecord: { archiveRecordId: string; archiveRecordRevisionId: string };
    readonly scope: unknown; readonly files: unknown };
  readonly permittedBy?: unknown;
  readonly exclusions?: unknown;
}

/**
 * Archive records a verified decision creates. Each is derived only from the
 * decision's own pinned disposition, its candidate subject and its policy pin,
 * so the operation writes exactly what the decision states.
 */
export function archiveEffectsOf(
  decision: AdmissionDecisionRecord,
  candidate: ArchiveCandidateRecord,
  at: string,
): readonly AdmissionRecord[] {
  if (!createsArchiveEffect(decision)) return Object.freeze([]);
  const { disposition } = decision;
  const body = (disposition.outcome === "superseded" ? disposition.replacement : disposition) as unknown as ArchiveBody;
  const outcome = body.outcome;
  const base = {
    schemaVersion: decision.schemaVersion, collectionId: decision.collectionId, disclosure: decision.disclosure,
    candidate: decision.candidate, policy: decision.policy, subject: candidate.subject,
    decision: { decisionId: decision.decisionId, decisionRevisionId: decision.revisionId, outcome }, createdAt: at,
  };
  const pin = (ref: { archiveRecordId: string; archiveRecordRevisionId: string }) =>
    ({ archiveRecordId: ref.archiveRecordId, archiveRecordRevisionId: ref.archiveRecordRevisionId });
  const dual = (archiveClass: string, ref: { archiveRecordId: string; archiveRecordRevisionId: string } | undefined) =>
    outcome === "both" && ref ? [{ relation: "dual-representation", archiveClass, archiveRecord: pin(ref) }] : [];
  const records: unknown[] = [];
  if (body.core) {
    const core = body.core;
    records.push({
      ...base, recordType: "core-archive-record", archiveClass: "core",
      archiveRecordId: core.archiveRecord.archiveRecordId, revisionId: core.archiveRecord.archiveRecordRevisionId,
      intake: core.intake, scope: core.scope, access: core.access, publicDownload: core.publicDownload,
      incompleteCoverage: core.incompleteCoverage,
      coverage: outcome === "partial"
        ? { kind: "partial", permittedBy: body.permittedBy, exclusions: body.exclusions } : { kind: "stated-scope" },
      links: dual("historical-registry", body.registry?.archiveRecord),
      doesNotImply: CORE_DOES_NOT_IMPLY,
    });
  }
  if (body.registry) {
    const registry = body.registry;
    records.push({
      ...base, recordType: "registry-archive-record", archiveClass: "historical-registry",
      archiveRecordId: registry.archiveRecord.archiveRecordId, revisionId: registry.archiveRecord.archiveRecordRevisionId,
      scope: registry.scope, files: registry.files, links: dual("core", body.core?.archiveRecord),
      doesNotImply: REGISTRY_DOES_NOT_IMPLY,
    });
  }
  return Object.freeze(records.map(record => parseAdmissionRecord(structuredClone(record))));
}
