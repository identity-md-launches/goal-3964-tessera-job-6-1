/**
 * Record-local rules that the JSON Schema cannot express. Each reads one
 * structurally valid record; none looks up another record or a grant.
 *
 * - a revision or a link never names its own record;
 * - every clause key used is one the record's policy pin lists, once per policy;
 * - withheld evidence makes the disclosure "mixed";
 * - a scope names each manifest once, at one revision;
 * - a complete-intake scope repeats the admission's own intake pin;
 * - partial inclusions and exclusions are disjoint, and exclusions are unique;
 * - incomplete-coverage findings and the clauses that let them pass match one to one;
 * - conflicting evidence and unknown criteria leave a stated uncertainty;
 * - a recused actor neither reviews, decides nor replaces another;
 * - admitting and declining outcomes cite evidence, an assessment, a review or a finding;
 * - "both" makes two records with distinct scopes, linked to each other.
 */
import type { ValidationIssue } from "../../index.js";
import type {
  AccessDeterminationRecord, AdmissionAssessmentRecord, AdmissionDecisionRecord, AdmissionPolicyRecord,
  AdmissionRecord, AdmissionReviewRecord, ArchiveRecordPin, ArtifactScope, CompleteIntakeScope, CoreAdmission, CoreArchiveRecord,
  EntriesScope, EvidenceReference, ExcludedEntry, FindingCitation, IncompleteCoverage, IntakePin, PolicyUse,
  Recusal, RegistryArchiveRecord, ReplacementDisposition,
} from "./types.js";

type Report = (path: string, message: string, params?: Record<string, unknown>) => void;

/** The disposition in effect: a superseding decision's replacement, else the decision's own. */
export function effectiveDisposition(decision: AdmissionDecisionRecord) {
  return decision.disposition.outcome === "superseded" ? decision.disposition.replacement : decision.disposition;
}

function unique<T>(items: readonly T[], keyOf: (item: T) => string, path: (index: number) => string,
  message: string, report: Report): void {
  const seen = new Set<string>();
  items.forEach((item, index) => {
    const key = keyOf(item);
    if (seen.has(key)) report(path(index), message);
    seen.add(key);
  });
}

function listed(policy: PolicyUse, clauseKey: string, path: string, report: Report): void {
  if (!policy.clauseKeys.includes(clauseKey)) report(path, "must be listed in policy.clauseKeys", { clauseKey });
}

function scopeRules(scope: ArtifactScope, path: string, report: Report): void {
  if (scope.kind === "complete-intake") {
    if (scope.entryCount < scope.partCount) report(`${path}/entryCount`, "must be at least partCount");
    return;
  }
  // Two revisions of one manifest, or one revision under two subjects, leave the scope ambiguous.
  unique(scope.manifests, ({ manifestId }) => manifestId, (i) => `${path}/manifests/${i}/manifestId`,
    "must name each manifest once, at one revision", report);
  unique(scope.manifests, ({ manifestRevisionId }) => manifestRevisionId, (i) => `${path}/manifests/${i}/manifestRevisionId`,
    "must pin each manifest revision once", report);
}

const entryId = (revisionId: string, entryKey: string) => JSON.stringify([revisionId, entryKey]);

function exclusionRules(scope: EntriesScope, exclusions: readonly ExcludedEntry[], policy: PolicyUse,
  path: string, report: Report): void {
  const included = new Set<string>();
  const revisions = new Map<string, string>();
  const subjects = new Map<string, string>();
  const agree = (pin: { manifestId: string; manifestRevisionId: string }) => {
    const known = revisions.get(pin.manifestId) ?? pin.manifestRevisionId;
    const subject = subjects.get(pin.manifestRevisionId) ?? pin.manifestId;
    revisions.set(pin.manifestId, known);
    subjects.set(pin.manifestRevisionId, subject);
    return known === pin.manifestRevisionId && subject === pin.manifestId;
  };
  for (const manifest of scope.manifests) {
    agree(manifest);
    for (const entryKey of manifest.entryKeys) included.add(entryId(manifest.manifestRevisionId, entryKey));
  }
  exclusions.forEach((entry, index) => {
    if (!agree(entry)) {
      report(`${path}/${index}/manifestRevisionId`, "must pin the same revision of a manifest throughout the scope");
    }
    if (included.has(entryId(entry.manifestRevisionId, entry.entryKey))) {
      report(`${path}/${index}/entryKey`, "must not also be included", { entryKey: entry.entryKey });
    }
    listed(policy, entry.clauseKey, `${path}/${index}/clauseKey`, report);
  });
  unique(exclusions, (entry) => entryId(entry.manifestRevisionId, entry.entryKey), (i) => `${path}/${i}/entryKey`,
    "must exclude each entry once", report);
}

function coreRules(core: { intake: IntakePin; scope: ArtifactScope; incompleteCoverage: readonly IncompleteCoverage[] },
  policy: PolicyUse, path: string, report: Report): void {
  scopeRules(core.scope, `${path}/scope`, report);
  if (core.scope.kind === "complete-intake" && (core.scope.intake.intakeId !== core.intake.intakeId ||
      core.scope.intake.intakeRevisionId !== core.intake.intakeRevisionId)) {
    report(`${path}/scope/intake`, "must equal the pinned intake");
  }
  core.incompleteCoverage.forEach(({ clauseKey }, i) =>
    listed(policy, clauseKey, `${path}/incompleteCoverage/${i}/clauseKey`, report));
  unique(core.incompleteCoverage, ({ findingId }) => findingId, (i) => `${path}/incompleteCoverage/${i}/findingId`,
    "must name each finding once", report);
}

/** Refused by default: each cited gap needs its own clause, and no clause passes an uncited gap. */
function coverageRules(findings: readonly FindingCitation[], core: CoreAdmission, path: string, report: Report): void {
  const id = (f: { findingId: string; findingRevisionId: string }) => entryId(f.findingRevisionId, f.findingId);
  const gaps = new Set(findings.filter(({ concern }) => concern === "incomplete-coverage").map(id));
  const passed = new Set(core.incompleteCoverage.map(id));
  findings.forEach((finding, index) => {
    if (finding.concern === "incomplete-coverage" && !passed.has(id(finding))) {
      report(`/findings/${index}`, "incomplete coverage needs an explicit policy clause in incompleteCoverage");
    }
  });
  core.incompleteCoverage.forEach((item, index) => {
    if (!gaps.has(id(item))) report(`${path}/incompleteCoverage/${index}`, "must be cited in findings as incomplete-coverage");
  });
}

function recusalRules(recusals: readonly Recusal[], acting: readonly { actorId: string; path: string }[], report: Report): void {
  const recused = new Set(recusals.map(({ actorId }) => actorId));
  unique(recusals, ({ actorId }) => actorId, (i) => `/recusals/${i}/actorId`, "must record each actor once", report);
  for (const { actorId, path } of acting) {
    if (recused.has(actorId)) report(path, "must not be recused from this record");
  }
  recusals.forEach(({ replacement }, index) => {
    if (replacement.kind === "designated" && recused.has(replacement.actorId)) {
      report(`/recusals/${index}/replacement/actorId`, "must not be a recused actor");
    }
  });
}

function sameRecord(a: ArchiveRecordPin, b: ArchiveRecordPin): boolean {
  return a.archiveRecordId === b.archiveRecordId || a.archiveRecordRevisionId === b.archiveRecordRevisionId;
}

function dispositionRules(decision: AdmissionDecisionRecord, disposition: ReplacementDisposition, report: Report): void {
  const path = decision.disposition.outcome === "superseded" ? "/disposition/replacement" : "/disposition";
  if ("core" in disposition) {
    coreRules(disposition.core, decision.policy, `${path}/core`, report);
    coverageRules(decision.findings, disposition.core, `${path}/core`, report);
  }
  if (disposition.outcome === "partial") {
    listed(decision.policy, disposition.permittedBy, `${path}/permittedBy`, report);
    exclusionRules(disposition.core.scope, disposition.exclusions, decision.policy, `${path}/exclusions`, report);
  }
  if (disposition.outcome === "both") {
    const { core, registry } = disposition;
    if (sameRecord(core.archiveRecord, registry.archiveRecord)) {
      report(`${path}/registry/archiveRecord`, "must be a separate record from the Core record");
    }
    if (core.scope.description === registry.scope.description) {
      report(`${path}/registry/scope/description`, "must state a scope distinct from the Core scope");
    }
  }
}

function decisionRules(decision: AdmissionDecisionRecord, report: Report): void {
  const effective = effectiveDisposition(decision);
  if (effective.outcome !== "withdrawn") dispositionRules(decision, effective, report);
  const open = effective.outcome === "deferred" || effective.outcome === "withdrawn";
  if (!open && !decision.evidence.length && !decision.assessments.length && !decision.reviews.length && !decision.findings.length) {
    report("/evidence", "this outcome must reference evidence, an assessment, a review or a finding");
  }
  if (decision.prior?.decisionId === decision.decisionId) report("/prior/decisionId", "must name another decision");
  if (decision.prior?.decisionRevisionId === decision.revisionId) {
    report("/prior/decisionRevisionId", "must differ from revisionId");
  }
  recusalRules(decision.recusals, [{ actorId: decision.authority.actorId, path: "/authority/actorId" }], report);
  if (!open) decision.recusals.forEach(({ replacement }, index) => {
    if (replacement.kind === "pending") {
      report(`/recusals/${index}/replacement/kind`, "a pending replacement allows only a deferred or withdrawn outcome");
    }
  });
}

function reviewRules(review: AdmissionReviewRecord, report: Report): void {
  unique(review.reviewers, ({ actorId }) => actorId, (i) => `/reviewers/${i}/actorId`, "must name each reviewer once", report);
  recusalRules(review.recusals, review.reviewers.map(({ actorId }, i) => ({ actorId, path: `/reviewers/${i}/actorId` })), report);
}

function assessmentRules({ evaluation, policy, uncertainty }: AdmissionAssessmentRecord, report: Report): void {
  if (evaluation.kind !== "eligibility") return;
  evaluation.criteria.forEach(({ clauseKey }, i) => listed(policy, clauseKey, `/evaluation/criteria/${i}/clauseKey`, report));
  unique(evaluation.criteria, ({ clauseKey }) => clauseKey, (i) => `/evaluation/criteria/${i}/clauseKey`,
    "must assess each clause once", report);
  if (!uncertainty.length && evaluation.criteria.some(({ result }) => result === "unknown")) {
    report("/uncertainty", "an unknown criterion must be stated as uncertainty");
  }
}

function policyRules({ clauses }: AdmissionPolicyRecord, report: Report): void {
  unique(clauses, ({ clauseKey }) => clauseKey, (i) => `/clauses/${i}/clauseKey`, "must name each clause once", report);
}

function determinationRules(record: AccessDeterminationRecord, report: Report): void {
  scopeRules(record.scope, "/scope", report);
  if (record.result === "allowed" && record.basis.grounds.includes("insufficient-evidence")) {
    report("/basis/grounds", "insufficient evidence cannot support an allowed result");
  }
  if (record.previousDetermination?.determinationId === record.determinationId) {
    report("/previousDetermination/determinationId", "must name another determination");
  }
  if (record.previousDetermination?.determinationRevisionId === record.revisionId) {
    report("/previousDetermination/determinationRevisionId", "must differ from revisionId");
  }
}

function archiveRecordRules(record: CoreArchiveRecord | RegistryArchiveRecord, report: Report): void {
  const self = { archiveRecordId: record.archiveRecordId, archiveRecordRevisionId: record.revisionId };
  record.links.forEach((link, index) => {
    if (sameRecord(link.archiveRecord, self)) report(`/links/${index}/archiveRecord`, "must name another record");
    if (link.relation === "dual-representation" && link.archiveClass === record.archiveClass) {
      report(`/links/${index}/archiveClass`, "must be the other archive class");
    }
  });
  unique(record.links, ({ archiveRecord }) => archiveRecord.archiveRecordId, (i) => `/links/${i}/archiveRecord`,
    "must link each record once", report);
  const duals = record.links.filter(({ relation }) => relation === "dual-representation").length;
  if (duals !== (record.decision.outcome === "both" ? 1 : 0)) {
    report("/links", "must hold one dual-representation link exactly when the decision outcome is both");
  }
  if (record.recordType === "registry-archive-record") return;
  coreRules(record, record.policy, "", report);
  if ((record.decision.outcome === "partial") !== (record.coverage.kind === "partial")) {
    report("/coverage/kind", "must be partial exactly when the decision outcome is partial");
  }
  if (record.coverage.kind === "partial") {
    listed(record.policy, record.coverage.permittedBy, "/coverage/permittedBy", report);
    if (record.scope.kind === "entries") {
      exclusionRules(record.scope, record.coverage.exclusions, record.policy, "/coverage/exclusions", report);
    } else {
      report("/scope/kind", "a partial scope must list its included entries");
    }
  }
}

function withheld(evidence: readonly EvidenceReference[]): boolean {
  return evidence.some((item) => item.kind === "evidence" && item.withheld !== undefined);
}

function commonRules(record: AdmissionRecord, report: Report): void {
  if ("previousRevisionId" in record && record.previousRevisionId === record.revisionId) {
    report("/previousRevisionId", "must differ from revisionId");
  }
  if ("conflicts" in record && record.conflicts.length && !record.uncertainty.length) {
    report("/uncertainty", "conflicting evidence must leave a stated uncertainty");
  }
  if ("findings" in record) {
    unique(record.findings, ({ findingId }) => findingId, (i) => `/findings/${i}/findingId`, "must cite each finding once", report);
  }
  if ("disclosure" in record && record.disclosure.classification === "public") {
    const evidence = [
      ..."evidence" in record ? record.evidence : [],
      ..."basis" in record ? record.basis.evidence : [],
      ..."conflicts" in record ? record.conflicts.flatMap((conflict) => conflict.evidence) : [],
    ];
    if (withheld(evidence)) report("/disclosure/classification", "must be mixed when evidence is withheld");
  }
}

/** All rule issues of a structurally valid record, in a stable order. */
export function admissionRuleIssues(record: AdmissionRecord): ValidationIssue[] {
  const errors: ValidationIssue[] = [];
  const report: Report = (path, message, params = {}) => {
    errors.push({ path, instancePath: path, schemaPath: "#/$comment", keyword: "consistency", message, params });
  };
  commonRules(record, report);
  switch (record.recordType) {
    case "admission-policy": policyRules(record, report); break;
    case "admission-assessment": assessmentRules(record, report); break;
    case "admission-review": reviewRules(record, report); break;
    case "admission-decision": decisionRules(record, report); break;
    case "access-determination": determinationRules(record, report); break;
    case "core-archive-record":
    case "registry-archive-record": archiveRecordRules(record, report); break;
    case "archive-candidate":
    case "admission-reassessment": break;
  }
  return errors;
}

/**
 * Whether two scopes name exactly the same entries of the same revisions.
 * Descriptions and order are ignored. Different kinds never compare equal:
 * without the manifests, no equality can be shown.
 */
export function sameArtifactScope(a: ArtifactScope, b: ArtifactScope): boolean {
  return scopeKey(a) === scopeKey(b);
}

/** A representation key. Ledger readers can also supply members expanded
 * from verified manifest parts without constructing a wire record. */
export function scopeKey(scope: Omit<CompleteIntakeScope, "description"> | {
  kind: "entries";
  manifests: readonly { manifestId: string; manifestRevisionId: string; entryKeys: readonly string[] }[];
}): string {
  if (scope.kind === "complete-intake") {
    const { intake, manifest, partCount, partsDigest, entryCount } = scope;
    return JSON.stringify([scope.kind, intake.intakeId, intake.intakeRevisionId, manifest.manifestId,
      manifest.manifestRevisionId, partCount, partsDigest, entryCount]);
  }
  return JSON.stringify([scope.kind, ...scope.manifests
    .map(({ manifestId, manifestRevisionId, entryKeys }) => JSON.stringify([manifestId, manifestRevisionId, [...entryKeys].sort()]))
    .sort()]);
}
