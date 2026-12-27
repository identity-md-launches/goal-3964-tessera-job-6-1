import {
  effectiveDisposition, sameArtifactScope, validateAdmissionRecord,
  type AccessDeterminationRecord, type AdmissionDecisionRecord, type AdmissionPolicyRecord,
  type ArchiveCandidateRecord, type ArtifactScope, type CoreAdmission, type ExcludedEntry,
  type IntakePin, type PolicyClause,
} from "../contracts/canonical/admission.js";
import type { PrivateFindingGateFacts } from "../persistence/admission-private.js";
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
  const cited = new Map(decision.findings.map(f => [f.findingId, f]));
  // A sealed id must not be copied into the rationale or another text
  // field either. The caller still owns disclosure review of the prose.
  for (const [id] of JSON.stringify(decision).matchAll(/urn:tessera:finding:[a-f0-9-]{36}/g)) {
    if (!published.has(id) || withheld.has(id)) {
      refuse("finding-reference", "Use only public Finding references.");
      return;
    }
  }
  for (const citation of cited.values()) {
    const finding = published.get(citation.findingId);
    if (!finding || finding.revisionId !== citation.findingRevisionId ||
        (citation.concern === "incomplete-coverage" && !finding.incomplete && finding.kind !== "incomplete-coverage")) {
      refuse("finding-reference", "Cite only verified public Finding revisions with their recorded coverage.");
      return;
    }
  }
  if (!core || !intake) return;

  // Record-local validation pairs each gap with a citation and an explicit
  // incomplete statement. Never mint a public pin from a private boolean.
  const gaps = new Set(core.incompleteCoverage.map(gap => gap.findingId));
  const coveredEntries = new Set(intake.findings.filter(f => gaps.has(f.findingId)).map(f => f.entryKey));
  let missingGap = privateFacts?.incompleteCoverage && !gaps.size;
  let missingCitation = false;
  for (const finding of published.values()) {
    if (finding.kind === "incomplete-coverage") {
      if (!gaps.has(finding.findingId)) missingGap = true;
    } else {
      // The public projection exposes observations without a security classifier.
      // An observation may precede the summary for the same incomplete file.
      if (!cited.has(finding.findingId)) missingCitation = true;
      if (finding.incomplete && !coveredEntries.has(finding.entryKey)) missingGap = true;
    }
  }
  if (missingGap) refuse("incomplete-coverage", "Record each coverage gap as incomplete under an explicit policy clause.");
  if (missingCitation) refuse("finding-citation", "Cite each published observation for this intake.");
}

/** Contract 3. No store lookups, policy text interpretation or rights inference. */
export function checkAdmissionDecision(input: AdmissionGateInput): AdmissionGateResult {
  const { decision, policy, candidate, intake, access, prior, privateFacts } = input;
  const refusals: AdmissionRefusal[] = [];
  const refuse: Refuse = (code, detail, clauseKey) => {
    if (clauseKey === undefined || clauseKey.includes("urn:tessera:finding:")) refusals.push({ code, detail });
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
    if (typeof privateFacts?.incompleteCoverage !== "boolean" || !Array.isArray(privateFacts.withheldSecurityFindingIds)) {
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
