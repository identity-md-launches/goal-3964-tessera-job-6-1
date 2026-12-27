/**
 * Types of the archive admission record family (Contract 3 §28-43). Semantics
 * are in ../admission.ts; schemas/admission/ holds the wire shapes.
 * Every ID suffix is a lowercase UUIDv4. Only validation, not a type, checks it.
 */
import type { FindingId } from "../finding.js";
import type { IntakeId, IntakeManifestPin } from "../intake.js";
import type { EvidenceId } from "../packages.js";
import type { ModelId, ModelVersionId, RevisionId, SourceId } from "../records.js";
import type { ReleaseAssertionId } from "../release-lineage.js";
import type { ArchiveClass } from "../status.js";

/** One curated collection. Its grants, curators and policies are its own. */
export type CollectionId = `urn:tessera:collection:${string}`;
export type AdmissionPolicyId = `urn:tessera:admission-policy:${string}`;
export type ArchiveCandidateId = `urn:tessera:archive-candidate:${string}`;
export type AdmissionAssessmentId = `urn:tessera:admission-assessment:${string}`;
export type AdmissionReviewId = `urn:tessera:admission-review:${string}`;
export type AdmissionDecisionId = `urn:tessera:admission-decision:${string}`;
export type AccessDeterminationId = `urn:tessera:access-determination:${string}`;
export type AdmissionReassessmentId = `urn:tessera:admission-reassessment:${string}`;
export type ArchiveRecordId = `urn:tessera:archive-record:${string}`;

type NonEmpty<T> = [T, ...T[]];

interface Envelope<K extends string> {
  schemaVersion: "1";
  recordType: K;
  revisionId: RevisionId;
  collectionId: CollectionId;
}

/** Policies and candidates are revised; every other admission record is immutable. */
type Revised =
  | { previousRevisionId?: never; revisionReason?: never }
  | { previousRevisionId: RevisionId; revisionReason: string };

// ---------------------------------------------------------------------------
// Pins: an identity and the exact revision relied on
// ---------------------------------------------------------------------------

export interface CandidatePin { candidateId: ArchiveCandidateId; candidateRevisionId: RevisionId }
export interface AssessmentPin { admissionAssessmentId: AdmissionAssessmentId; admissionAssessmentRevisionId: RevisionId }
export interface ReviewPin { reviewId: AdmissionReviewId; reviewRevisionId: RevisionId }
export interface ReassessmentPin { reassessmentId: AdmissionReassessmentId; reassessmentRevisionId: RevisionId }
export interface DecisionPin { decisionId: AdmissionDecisionId; decisionRevisionId: RevisionId }
export interface DeterminationPin { determinationId: AccessDeterminationId; determinationRevisionId: RevisionId }
export interface ArchiveRecordPin { archiveRecordId: ArchiveRecordId; archiveRecordRevisionId: RevisionId }
export interface IntakePin { intakeId: IntakeId; intakeRevisionId: RevisionId }
/** Only an allowed determination can stand behind a Core scope. */
export type AccessPin = DeterminationPin & { result: "allowed" };

// ---------------------------------------------------------------------------
// Authority, policy, evidence and disclosure
// ---------------------------------------------------------------------------

export type AdmissionAction = "admission.submit" | "admission.decide" | "access.determine";

/** Who acted, under which grant. The caller checks the grant; the record only states it. */
export interface AdmissionAuthority<A extends AdmissionAction = AdmissionAction> {
  actorId: string;
  capabilityId: string;
  action: A;
  /** The institutional or policy basis of the authority. */
  basis: string;
}

/** Attribution without a claim of decision authority. */
export interface AdmissionAttribution { actorId: string; basis: string }

/** The exact policy revision applied. Every clause key used in the record is listed here. */
export interface PolicyUse {
  policyId: AdmissionPolicyId;
  policyRevisionId: RevisionId;
  policyVersion: string;
  clauseKeys: string[];
}

export type PublishedRecordType =
  | "model" | "model-version" | "artifact" | "source" | "release-assertion" | "lineage-assertion"
  | "package-manifest" | "completeness-assessment" | "occurrence" | "transformation" | "change" | "intake-disposition";

export type EvidenceReference =
  /** Opaque and never resolved. withheld names only the class of restriction. */
  | { kind: "evidence"; evidenceId: EvidenceId; withheld?: "restricted" | "confidential" | "personal-sensitive" }
  | { kind: "record"; recordType: PublishedRecordType; recordId: string; revisionId: RevisionId };

export interface FindingPin { findingId: FindingId; findingRevisionId: RevisionId }

/**
 * A published Finding Record revision. A sealed or restricted Finding has no
 * public record: it must not be cited, counted or described in this family.
 */
export type FindingCitation = FindingPin & {
  concern: "incomplete-coverage" | "security" | "privacy" | "integrity" | "authenticity" | "other";
  /** How the finding was weighed. Not a new verdict on it. */
  treatment: string;
};

/** Both sides of conflicting evidence, and why it does or does not prevent the outcome. */
export interface EvidenceConflict {
  description: string;
  evidence: [EvidenceReference, EvidenceReference, ...EvidenceReference[]];
  effect: string;
}

/** Every record here is public. "mixed" says that it relies on withheld evidence. */
export type AdmissionDisclosure =
  | { classification: "public" }
  | { classification: "mixed"; restrictions: NonEmpty<string> };

export interface Recusal {
  actorId: string;
  conflict: string;
  scope: string;
  replacement:
    | { kind: "designated"; actorId: string; process: string }
    | { kind: "not-required"; reason: string }
    | { kind: "pending" };
}

interface Assessed {
  evidence: EvidenceReference[];
  findings: FindingCitation[];
  /** Empty states that no material uncertainty was identified. */
  uncertainty: string[];
}

export type AdmissionSubject =
  | { kind: "resolved"; modelId: ModelId; modelVersionId?: ModelVersionId; releaseAssertionId?: ReleaseAssertionId }
  | { kind: "unresolved"; description: string };

// ---------------------------------------------------------------------------
// Scopes
// ---------------------------------------------------------------------------

export interface ManifestEntries extends IntakeManifestPin { entryKeys: NonEmpty<string> }

/** Exactly the listed entries of exactly the pinned manifest revisions. */
export interface EntriesScope {
  kind: "entries";
  description: string;
  manifests: NonEmpty<ManifestEntries>;
}

/**
 * Every entry of every part of one multipart (v2) intake. The primary pin,
 * partCount and partsDigest repeat the disposition's, so the scope stays exact
 * without listing entries that would not fit one record.
 */
export interface CompleteIntakeScope {
  kind: "complete-intake";
  description: string;
  intake: IntakePin;
  manifest: IntakeManifestPin;
  partCount: number;
  partsDigest: string;
  entryCount: number;
}

export type ArtifactScope = EntriesScope | CompleteIntakeScope;

export interface ExcludedEntry extends IntakeManifestPin {
  entryKey: string;
  clauseKey: string;
  reason: string;
}

/** Historical scope only. It has no member that could name a file or manifest. */
export interface RegistryScope { description: string; limitations: NonEmpty<string> }

export interface RegistryFiles {
  retained: false;
  state: "not-retained" | "unavailable" | "not-acquired" | "restricted" | "outside-scope";
  statement: string;
}

/** A clause lets this coverage pass. It stays incomplete. */
export type IncompleteCoverage = FindingPin & { clauseKey: string; coverage: "incomplete"; statement: string };

/** The consequence of Core admission for its exact scope. There is no second approval. */
export interface PublicDownloadConsequence {
  action: "public-download";
  trigger: "core-admission";
  appliesTo: "admitted-scope-only";
  furtherApproval: "none";
}

// ---------------------------------------------------------------------------
// Decision outcomes
// ---------------------------------------------------------------------------

export interface CoreAdmission<S extends ArtifactScope = ArtifactScope> {
  /** The Core record this decision creates. */
  archiveRecord: ArchiveRecordPin;
  intake: IntakePin;
  scope: S;
  access: AccessPin;
  publicDownload: PublicDownloadConsequence;
  incompleteCoverage: IncompleteCoverage[];
}

export interface RegistryAdmission {
  /** The Registry record this decision creates. */
  archiveRecord: ArchiveRecordPin;
  scope: RegistryScope;
  files: RegistryFiles;
}

/** The new disposition a superseding decision may state. */
export type ReplacementDisposition =
  | { outcome: "core"; core: CoreAdmission }
  | { outcome: "registry"; registry: RegistryAdmission }
  | { outcome: "both"; core: CoreAdmission; registry: RegistryAdmission }
  | { outcome: "partial"; core: CoreAdmission<EntriesScope>; permittedBy: string; exclusions: NonEmpty<ExcludedEntry> }
  | { outcome: "deferred"; considered: NonEmpty<ArchiveClass>; state: "open"; openConditions: NonEmpty<string> }
  | { outcome: "declined"; considered: NonEmpty<ArchiveClass>; reconsideration: "permitted" };

export type PlainDisposition =
  | ReplacementDisposition
  | { outcome: "withdrawn"; considered: NonEmpty<ArchiveClass>; effect: "request-only" };

export type AdmissionDisposition =
  | PlainDisposition
  | { outcome: "superseded"; replacement: ReplacementDisposition };
export type AdmissionOutcome = AdmissionDisposition["outcome"];

export type PriorDecision<R extends string> = DecisionPin & {
  relation: R;
  reason: string;
  reassessment?: ReassessmentPin;
};

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export interface PolicyClause {
  /** The clause's name, unique in this revision. */
  clauseKey: string;
  /** What the clause may be used for. Its criteria are the statement's, never code's. */
  kind: "criterion" | "procedure" | "permits-partial" | "permits-incomplete-coverage" | "excludes-entries" | "access";
  statement: string;
}

export type AdmissionPolicyRecord = Envelope<"admission-policy"> & Revised & {
  policyId: AdmissionPolicyId;
  policyVersion: string;
  title: string;
  /** The archive classes this collection offers under this policy. */
  archiveClasses: NonEmpty<ArchiveClass>;
  clauses: NonEmpty<PolicyClause>;
  publishedBy: AdmissionAttribution;
  effectiveFrom: string;
};

export type ArchiveCandidateRecord = Envelope<"archive-candidate"> & Revised & {
  candidateId: ArchiveCandidateId;
  proposedClasses: NonEmpty<ArchiveClass>;
  subject: AdmissionSubject;
  proposedScope: string;
  submittedBy: AdmissionAuthority<"admission.submit">;
  discoveredBy?: { kind: "source"; sourceId: SourceId } | { kind: "process"; process: string };
  intake?: IntakePin;
  significance?: NonEmpty<string>;
  lossRisk?: NonEmpty<string>;
  evidence: EvidenceReference[];
  openQuestions: string[];
  submittedAt: string;
  disclosure: AdmissionDisclosure;
};

export interface CriterionResult {
  clauseKey: string;
  result: "met" | "not-met" | "unknown" | "not-applicable";
  note: string;
}

export type AdmissionEvaluation =
  | {
    kind: "eligibility";
    outcome: "eligible-core" | "eligible-registry" | "eligible-both" | "ineligible" | "pending" | "not-assessable";
    criteria: NonEmpty<CriterionResult>;
  }
  | { kind: "portfolio"; contribution: string; redundancy?: string; sustainability?: string };

export type AdmissionAssessmentRecord = Envelope<"admission-assessment"> & Assessed & {
  admissionAssessmentId: AdmissionAssessmentId;
  candidate: CandidatePin;
  policy: PolicyUse;
  considered: NonEmpty<ArchiveClass>;
  scope: string;
  evaluation: AdmissionEvaluation;
  assessedBy: AdmissionAttribution;
  rationale: string;
  assessedAt: string;
  disclosure: AdmissionDisclosure;
};

export type AdmissionReviewRecord = Envelope<"admission-review"> & Assessed & {
  reviewId: AdmissionReviewId;
  candidate: CandidatePin;
  policy: PolicyUse;
  considered: NonEmpty<ArchiveClass>;
  scope: string;
  reviewers: NonEmpty<{ actorId: string; disclosedConflict?: string }>;
  recordedBy: AdmissionAttribution;
  assessments: AssessmentPin[];
  conflicts: EvidenceConflict[];
  missingInformation: string[];
  dissent: string[];
  recusals: Recusal[];
  /** A recommendation, never a decision. */
  conclusion: { recommends: ReplacementDisposition["outcome"]; rationale: string };
  conditions: string[];
  reviewedAt: string;
  disclosure: AdmissionDisclosure;
};

export type AdmissionDecisionRecord = Envelope<"admission-decision"> & Assessed & {
  decisionId: AdmissionDecisionId;
  candidate: CandidatePin;
  /** What was decided about, in words. The exact entries are in the disposition. */
  scope: string;
  policy: PolicyUse;
  rationale: string;
  conflicts: EvidenceConflict[];
  assessments: AssessmentPin[];
  reviews: ReviewPin[];
  recusals: Recusal[];
  conditions: string[];
  decidedAt: string;
  disclosure: AdmissionDisclosure;
} & (
  | {
    disposition: ReplacementDisposition;
    authority: AdmissionAuthority<"admission.decide">;
    prior?: PriorDecision<"reconsiders">;
  }
  | {
    disposition: Extract<PlainDisposition, { outcome: "withdrawn" }>;
    authority: AdmissionAuthority<"admission.submit">;
    prior?: PriorDecision<"withdraws">;
  }
  | {
    disposition: Extract<AdmissionDisposition, { outcome: "superseded" }>;
    authority: AdmissionAuthority<"admission.decide">;
    prior: PriorDecision<"supersedes" | "corrects" | "reaffirms">;
  }
);

/** D-08's answer to one question: may this exact scope be publicly downloaded? */
export type AccessDeterminationRecord = Envelope<"access-determination"> & {
  determinationId: AccessDeterminationId;
  action: "public-download";
  scope: ArtifactScope;
  result: "allowed" | "restricted" | "denied" | "unknown";
  basis: {
    grounds: NonEmpty<"rights" | "legal" | "privacy" | "security" | "policy" | "insufficient-evidence">;
    /** Why the result follows. An evidence link alone is no permission. */
    statement: string;
    /** Never empty for an allowed result. */
    evidence: EvidenceReference[];
  };
  authority: AdmissionAuthority<"access.determine">;
  /** Never empty for a restricted result. */
  conditions: string[];
  findings: FindingCitation[];
  /** Never empty for an unknown result. */
  uncertainty: string[];
  notDetermined: ["redistribution", "mirroring", "modification", "execution"];
  /** The determination this one follows. It changes current access, not past decisions. */
  previousDetermination?: DeterminationPin & { reason: string };
  determinedAt: string;
  disclosure: AdmissionDisclosure;
};

export type AdmissionReassessmentRecord = Envelope<"admission-reassessment"> & {
  reassessmentId: AdmissionReassessmentId;
  candidate: CandidatePin;
  decision: DecisionPin;
  trigger: "new-evidence" | "correction" | "policy-change" | "rights-change" | "artifact-recovery"
    | "key-compromise" | "conflict-of-interest" | "appeal" | "access-change";
  /** Required for an access-change trigger. */
  access?: DeterminationPin;
  requestedBy: AdmissionAuthority<"admission.submit" | "admission.decide">;
  reason: string;
  evidence: EvidenceReference[];
  /** Opening a case never suspends, reverses or erases the decision. */
  effectOnPriorDecision: "none";
  openedAt: string;
  disclosure: AdmissionDisclosure;
};

export interface ArchiveLink {
  relation: "dual-representation" | "earlier-record" | "replaces";
  /** The class of the linked record. */
  archiveClass: ArchiveClass;
  archiveRecord: ArchiveRecordPin;
}

interface ArchiveRecordBase {
  archiveRecordId: ArchiveRecordId;
  candidate: CandidatePin;
  policy: PolicyUse;
  subject: AdmissionSubject;
  links: ArchiveLink[];
  createdAt: string;
  disclosure: AdmissionDisclosure;
}

export type CoreArchiveRecord = Envelope<"core-archive-record"> & ArchiveRecordBase & {
  archiveClass: "core";
  /** outcome is the effective one: a superseding decision's replacement outcome. */
  decision: DecisionPin & { outcome: "core" | "both" | "partial" };
  intake: IntakePin;
  scope: ArtifactScope;
  coverage:
    | { kind: "stated-scope" }
    | { kind: "partial"; permittedBy: string; exclusions: NonEmpty<ExcludedEntry> };
  /** Access as decided. Current access is the latest determination for the scope. */
  access: AccessPin;
  publicDownload: PublicDownloadConsequence;
  incompleteCoverage: IncompleteCoverage[];
  doesNotImply: ["rights", "authenticity", "integrity", "safety", "preservation", "retrievability"];
};

export type RegistryArchiveRecord = Envelope<"registry-archive-record"> & ArchiveRecordBase & {
  archiveClass: "historical-registry";
  decision: DecisionPin & { outcome: "registry" | "both" };
  scope: RegistryScope;
  files: RegistryFiles;
  doesNotImply: ["file-possession", "file-availability", "rights", "authenticity", "integrity", "safety"];
};

export type AdmissionRecord =
  | AdmissionPolicyRecord | ArchiveCandidateRecord | AdmissionAssessmentRecord | AdmissionReviewRecord
  | AdmissionDecisionRecord | AccessDeterminationRecord | AdmissionReassessmentRecord
  | CoreArchiveRecord | RegistryArchiveRecord;
export type AdmissionRecordType = AdmissionRecord["recordType"];
