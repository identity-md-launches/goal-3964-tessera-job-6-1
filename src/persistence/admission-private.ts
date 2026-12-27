/**
 * Private bridge between admission decisions and the Findings of an intake.
 *
 * A sealed (embargoed) Finding must weigh on a decision without appearing in it.
 * `inspectPrivateAdmissionFindings` gives the gates what they need, and
 * `recordPrivateAdmissionEvidence` keeps the decision's citations of the withheld
 * Findings beside the public records, in the same transaction.
 *
 * All three functions need a live writer transaction. A read snapshot, which is what
 * discovery, inspect and export use, is refused. Nothing here is a public record, and
 * this module is not re-exported by index.ts. Never put a result in a record, receipt,
 * error or log: identities and their number are as private as the content.
 */
import { effectiveDisposition } from "../contracts/canonical/admission.js";
import { admissionReader } from "./admission-store.js";
import { PersistenceError, type JsonValue, type RevisionId, type StoreTransaction } from "./contracts.js";
import { claimIntake, type WithheldFinding } from "./intake-state.js";

export interface AdmissionManifestPin {
  readonly manifestId: string;
  readonly manifestRevisionId: string;
}

export interface PrivateFindingGateFacts {
  /** True when a public or still sealed Finding of the intake reports incomplete coverage. */
  readonly incompleteCoverage: boolean;
  /**
   * Findings still sealed, other than coverage summaries, ordered by id. A Finding
   * leaves this list in the transaction that publishes it, and is then cited publicly.
   */
  readonly withheldSecurityFindingIds: readonly string[];
}

/** What a decision weighed but could not cite publicly. */
export interface PrivateAdmissionEvidence {
  readonly decisionId: string;
  readonly decisionRevisionId: string;
  readonly intakeOperationRef: string;
  /** Every Finding withheld when the decision was made, ordered by id. May be empty. */
  readonly findings: readonly WithheldFinding[];
}

const INCOMPLETE = "Inspection was incomplete. Other observations may be missing.";
const PAGE = 10_000;

const inconsistent = (): PersistenceError => new PersistenceError("integrity", "The intake projection is inconsistent");
const invalid = (message: string): PersistenceError => new PersistenceError("invalid-request", message);

function pinMap(manifestPins: readonly AdmissionManifestPin[]): Map<string, string> {
  const pins = new Map<string, string>();
  if (!Array.isArray(manifestPins) || manifestPins.length < 1) throw invalid("Invalid manifest pins");
  for (const pin of manifestPins as readonly AdmissionManifestPin[]) {
    if (typeof pin?.manifestId !== "string" || typeof pin.manifestRevisionId !== "string" || pins.has(pin.manifestId)) {
      throw invalid("Invalid manifest pins");
    }
    pins.set(pin.manifestId, pin.manifestRevisionId);
  }
  return pins;
}

/** The withheld Findings of the intake, each of them about one of the pinned manifests. */
async function withheld(tx: StoreTransaction, operationRef: string, pins: ReadonlyMap<string, string>) {
  const findings = await claimIntake.admission.withheld(tx, operationRef);
  if (findings.some(f => pins.get(f.manifestId) !== f.manifestRevisionId)) throw inconsistent();
  return findings;
}

/**
 * Call in the writer transaction that appends the decision, after readParts verified
 * every pin of the intake `operationRef`. Returns gate facts only, never a payload.
 */
export async function inspectPrivateAdmissionFindings(
  tx: StoreTransaction,
  operationRef: string,
  manifestPins: readonly AdmissionManifestPin[],
): Promise<PrivateFindingGateFacts> {
  const pins = pinMap(manifestPins);
  const sealed = await withheld(tx, operationRef, pins);
  let incompleteCoverage = sealed.some(f => f.incomplete);
  // A released Finding was published by the release's own operation, so match the pins too.
  for (let after = 0; ;) {
    const page = await tx.listRevisions(after, PAGE);
    for (const { record, operationRef: publishedBy } of page) {
      if (record.recordType !== "finding") continue;
      const pinned = pins.get(record.manifest.manifestId) === record.manifest.manifestRevisionId;
      if (!pinned && publishedBy === operationRef) throw inconsistent();
      if (pinned && record.finding.limitations.includes(INCOMPLETE)) incompleteCoverage = true;
    }
    if (page.length < PAGE) break;
    after = page[page.length - 1].sequence;
  }
  return Object.freeze({
    incompleteCoverage,
    withheldSecurityFindingIds: Object.freeze(sealed.filter(f => f.concern === "security").map(f => f.findingId)),
  });
}

/**
 * Records privately every Finding of the intake that was withheld from the decision.
 * Call after appendAdmissionRecords and before appendOperation, on the same
 * transaction, for each decision that pins an intake directly or through its candidate.
 *
 * It commits or rolls back with the decision, and a failure fails the transaction even
 * when the caller catches it. A decision already in the ledger cannot gain evidence.
 * Resolves to nothing, so a receipt cannot disclose that anything was withheld.
 */
export async function recordPrivateAdmissionEvidence(
  tx: StoreTransaction,
  decisionRevisionId: RevisionId,
  operationRef: string,
  manifestPins: readonly AdmissionManifestPin[],
): Promise<void> {
  return claimIntake.admission.required(tx, async () => {
    const pins = pinMap(manifestPins);
    const reader = admissionReader(tx);
    const row = await reader.revision(decisionRevisionId);
    if (row?.record.recordType !== "admission-decision" || await tx.operation(row.operationRef) !== null) {
      throw invalid("Private evidence needs a decision of this transaction");
    }
    const decision = row.record;
    const disposition = effectiveDisposition(decision);
    const candidate = (await reader.revision(decision.candidate.candidateRevisionId))?.record;
    const intake = "core" in disposition ? disposition.core.intake
      : candidate?.recordType === "archive-candidate" ? candidate.intake : undefined;
    const pinned = intake && await reader.revision(intake.intakeRevisionId);
    if (pinned?.recordType !== "intake-disposition" || pinned.operationRef !== operationRef) {
      throw invalid("The decision does not pin this intake");
    }
    const evidence: PrivateAdmissionEvidence = {
      decisionId: decision.decisionId, decisionRevisionId, intakeOperationRef: operationRef,
      findings: await withheld(tx, operationRef, pins),
    };
    await claimIntake.admission.putEvidence(tx, decisionRevisionId, evidence as unknown as JsonValue);
  });
}

/**
 * The private evidence of a decision, or null when none was recorded. For a caller that
 * has already authorized access to withheld Findings; it applies no authorization itself.
 */
export async function privateAdmissionEvidence(
  tx: StoreTransaction, decisionRevisionId: RevisionId,
): Promise<PrivateAdmissionEvidence | null> {
  return await claimIntake.admission.evidence(tx, decisionRevisionId) as unknown as PrivateAdmissionEvidence | null;
}
