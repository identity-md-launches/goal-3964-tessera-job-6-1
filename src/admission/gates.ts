import {
  effectiveDisposition, sameArtifactScope, validateAdmissionRecord,
  type AccessDeterminationRecord, type AdmissionDecisionRecord, type AdmissionPolicyRecord,
  type ArchiveCandidateRecord, type ArtifactScope, type CoreAdmission, type ExcludedEntry,
  type IncompleteCoverage, type IntakePin, type PolicyClause,
} from "../contracts/canonical/admission.js";
import { matchesPrivateCoverage, type PrivateFindingGateFacts } from "../persistence/admission-private.js";
import { canonicalDigest } from "../persistence/jcs.js";
import type { AdmissionFinding, AdmissionIntake } from "./intake.js";

/** The caller resolves pins, grants and current heads in one transaction. */
export interface AdmissionGateInput {
  readonly decision: AdmissionDecisionRecord;
  readonly policy: AdmissionPolicyRecord;
  readonly candidate: ArchiveCandidateRecord;
  /** Verified by readAdmissionIntake. Required with privateFacts for every Core scope. */
  readonly intake?: AdmissionIntake;
  readonly privateFacts?: PrivateFindingGateFacts;
  /** Supplied separately from the public decision, never included in its policy use. */
  readonly privateIncompleteCoverage?: readonly IncompleteCoverage[];
  readonly access?: AccessDeterminationRecord;
  readonly prior?: AdmissionDecisionRecord;
}

export interface AdmissionRefusal {
  code: string;
  clauseKey?: string;
  detail: string;
}

export type AdmissionGateResult = { ok: true } | { ok: false; refusals: AdmissionRefusal[] };
type Refuse = (code: string, detail: string, clauseKey?: string) => void;

function sameIntake(a: IntakePin, b: IntakePin): boolean {
  return a.intakeId === b.intakeId && a.intakeRevisionId === b.intakeRevisionId;
}

/** A partition of verified entries. An exclusion may be missing, an inclusion may not. */
function coversIntake(scope: ArtifactScope, exclusions: readonly ExcludedEntry[], intake: AdmissionIntake): boolean {
  const { manifests, entries } = intake;
  if (scope.kind === "complete-intake") {
    return scope.partCount === manifests.length && scope.entryCount === entries.length &&
      scope.manifest.manifestId === manifests[0].manifestId &&
      scope.manifest.manifestRevisionId === manifests[0].manifestRevisionId &&
      scope.partsDigest === canonicalDigest(manifests.map(part => part.sha256)) &&
      entries.every(entry => entry.presence === "present");
  }

  const parts = new Map(manifests.map(part => [part.manifestRevisionId, part.manifestId]));
  // readAdmissionIntake verifies globally unique file-N keys across all parts.
  const remaining = new Map(entries.map(entry => [entry.entryKey, entry]));
  for (const part of scope.manifests) {
    if (parts.get(part.manifestRevisionId) !== part.manifestId) return false;
    for (const key of part.entryKeys) {
      const entry = remaining.get(key);
      if (entry?.manifestRevisionId !== part.manifestRevisionId || entry.presence !== "present") return false;
      remaining.delete(key);
    }
  }
  for (const entry of exclusions) {
    if (parts.get(entry.manifestRevisionId) !== entry.manifestId ||
        remaining.get(entry.entryKey)?.manifestRevisionId !== entry.manifestRevisionId) return false;
    remaining.delete(entry.entryKey);
  }
  return remaining.size === 0;
}

function checkFindings(input: AdmissionGateInput, core: CoreAdmission | undefined, refuse: Refuse): void {
  const { decision, intake, privateFacts } = input;
  const published = new Map<string, AdmissionFinding>(intake?.findings.map(f => [f.findingId, f]));
  const withheld = new Set(privateFacts?.withheldSecurityFindingIds);
  const sealedGaps = privateFacts?.sealedGaps ?? [];
  const sealedObservations = privateFacts?.sealedObservations ?? [];
  const sealedRevisions = new Set<string>();
  for (const finding of [...sealedGaps, ...sealedObservations]) {
    withheld.add(finding.findingId);
    sealedRevisions.add(finding.findingRevisionId);
  }
  const cited = new Map(decision.findings.map(f => [f.findingId, f]));
  // A sealed id must not be copied into the rationale or another text
  // field either. The caller still owns disclosure review of the prose.
  for (const [id, kind] of JSON.stringify(decision).matchAll(/urn:tessera:(finding|revision):[a-f0-9-]{36}/g)) {
    if (kind === "revision" ? sealedRevisions.has(id) : !published.has(id) || withheld.has(id)) {
      refuse("finding-reference", "Use only public Finding references.");
      return;
    }
  }
  for (const citation of cited.values()) {
    const finding = published.get(citation.findingId);
    if (!finding || finding.revisionId !== citation.findingRevisionId ||
        (citation.concern === "incomplete-coverage" && finding.kind !== "incomplete-coverage")) {
      refuse("finding-reference", "Cite only verified public Finding revisions with their recorded coverage.");
      return;
    }
  }
  const exceptions = input.privateIncompleteCoverage === undefined ? [] : input.privateIncompleteCoverage;
  let missingGap = !matchesPrivateCoverage(input.policy, core ? sealedGaps : [], exceptions);
  // A summary is a gap. An observation on the same file carries its
  // limitation too, even when only one of the two has been released.
  if (core && intake) {
    const gaps = new Set(core.incompleteCoverage.map(g => g.findingId));
    const covered = new Set<string>();
    const key = (f: { manifestRevisionId: string; entryKey: string | null }) =>
      JSON.stringify([f.manifestRevisionId, f.entryKey]);
    for (const f of published.values()) {
      if (f.kind !== "incomplete-coverage") continue;
      if (!gaps.has(f.findingId)) missingGap = true;
      covered.add(key(f));
    }
    for (const f of sealedGaps) covered.add(key(f));
    if (privateFacts?.incompleteCoverage && !covered.size) missingGap = true;
    for (const f of [...published.values(), ...sealedObservations]) {
      if (f.incomplete && !covered.has(key(f))) missingGap = true;
    }
  }
  // The legacy two-field helper only supported Core citation checks.
  // Full transaction facts require citations for every outcome with intake.
  const missingCitation = (core || privateFacts?.evidenceStatus) &&
    [...published.values()].some(f => f.kind === "observation" && !cited.has(f.findingId));
  if (missingGap) refuse("incomplete-coverage", "Record each coverage gap as incomplete under an explicit policy clause.");
  if (missingCitation) refuse("finding-citation", "Cite each published observation for this intake.");
}

/** Contract 3. No store lookups, policy text interpretation or rights inference. */
export function checkAdmissionDecision(input: AdmissionGateInput): AdmissionGateResult {
  const { decision, policy, candidate, intake, access, prior, privateFacts } = input;
  const refusals: AdmissionRefusal[] = [];
  const refuse: Refuse = (code, detail, clauseKey) => {
    if (clauseKey === undefined || /urn:tessera:(finding|revision):/.test(clauseKey)) refusals.push({ code, detail });
    else refusals.push({ code, detail, clauseKey });
  };

  // Closed shapes enforce file-free Registry, deferred conditions, prior
  // relations, consequence, distinct dual scopes and disjoint partial lists.
  for (const [record, type] of [
    [decision, "admission-decision"], [policy, "admission-policy"], [candidate, "archive-candidate"],
  ] as const) {
    if (record?.recordType !== type || !validateAdmissionRecord(record).valid) {
      refuse("invalid-record", `A valid ${type} record is required.`);
    }
  }
  if (refusals.length) return { ok: false, refusals };

  const disposition = effectiveDisposition(decision);
  const { collectionId, policy: use } = decision;
  if (candidate.collectionId !== collectionId || candidate.candidateId !== decision.candidate.candidateId ||
      candidate.revisionId !== decision.candidate.candidateRevisionId) {
    refuse("candidate-pin", "Use the exact candidate revision in this collection.");
  }
  if (policy.collectionId !== collectionId || policy.policyId !== use.policyId ||
      policy.revisionId !== use.policyRevisionId || policy.policyVersion !== use.policyVersion) {
    refuse("policy-pin", "Use the named policy revision and version in this collection.");
  }
  if (decision.prior && (!prior || prior.recordType !== "admission-decision" || !validateAdmissionRecord(prior).valid ||
      prior.collectionId !== collectionId || prior.candidate.candidateId !== candidate.candidateId ||
      prior.decisionId !== decision.prior.decisionId || prior.revisionId !== decision.prior.decisionRevisionId)) {
    refuse("prior-pin", "Provide the cited prior decision for this candidate and collection.");
  }
  if (disposition.outcome === "withdrawn" && decision.authority.actorId !== candidate.submittedBy.actorId) {
    refuse("submitter", "Only the submitter may withdraw this request.");
  }

  const core = "core" in disposition ? disposition.core : undefined;
  const classes = new Set(policy.archiveClasses);
  if ((core && !classes.has("core")) || ("registry" in disposition && !classes.has("historical-registry")) ||
      ("considered" in disposition && disposition.considered.some(c => !classes.has(c)))) {
    refuse("archive-class", "The policy must offer each target class.");
  }
  const clauses = new Map(policy.clauses.map(c => [c.clauseKey, c.kind]));
  const requireKind = (key: string, kind: PolicyClause["kind"]) => {
    if (clauses.has(key) && clauses.get(key) !== kind) refuse("clause-kind", `Requires a ${kind} clause.`, key);
  };
  for (const key of use.clauseKeys) {
    if (!clauses.has(key)) refuse("unknown-clause", "The named clause must exist in the pinned policy.", key);
  }
  if (disposition.outcome === "partial") {
    requireKind(disposition.permittedBy, "permits-partial");
    for (const entry of disposition.exclusions) requireKind(entry.clauseKey, "excludes-entries");
  }
  if (core) {
    for (const gap of core.incompleteCoverage) requireKind(gap.clauseKey, "permits-incomplete-coverage");
    if (!intake || !sameIntake(core.intake, intake) || (candidate.intake && !sameIntake(candidate.intake, intake))) {
      refuse("intake-pin", "Core requires the exact verified intake.");
    } else if (!coversIntake(core.scope, disposition.outcome === "partial" ? disposition.exclusions : [], intake)) {
      refuse("manifest-entries", "Include only present entries and account for every omission through partial admission.");
    }
    if (typeof privateFacts?.incompleteCoverage !== "boolean" || !Array.isArray(privateFacts.withheldSecurityFindingIds) ||
        (privateFacts.intakeOperationRef !== undefined && privateFacts.intakeOperationRef !== intake?.operationRef) ||
        (privateFacts.evidenceStatus !== undefined && (privateFacts.evidenceStatus !== "verified" ||
          !Array.isArray(privateFacts.sealedGaps) || !Array.isArray(privateFacts.sealedObservations)))) {
      refuse("gate-facts", "Core requires verified gate facts.");
    }
    if (!access || access.recordType !== "access-determination" || !validateAdmissionRecord(access).valid ||
        access.collectionId !== collectionId || access.result !== "allowed" ||
        access.determinationId !== core.access.determinationId || access.revisionId !== core.access.determinationRevisionId ||
        !sameArtifactScope(core.scope, access.scope)) {
      refuse("public-download", "Pin current allowed access for this exact scope or choose deferred, declined or registry.");
    }
  }
  checkFindings(input, core, refuse);
  return refusals.length ? { ok: false, refusals } : { ok: true };
}
