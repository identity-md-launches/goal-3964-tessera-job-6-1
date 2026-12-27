import { ADMISSION_SUBJECT_FIELDS, type AdmissionRecord } from "../contracts/canonical/admission.js";

import type { ArtifactPin, LineageEndpoint } from "../contracts/canonical/index.js";
import type { CanonicalRecord } from "./contracts.js";

type Reference = { field: string; kind: "subject" | "revision"; id: string };

// The structural store also accepts partial records. Keep original positions
// even when an entry contributes no references.
function each<T>(items: readonly T[] | undefined, visit: (item: T, index: number) => void): void {
  if (Array.isArray(items)) items.forEach((item, index) => {
    if (item != null) visit(item, index);
  });
}

/**
 * Direct links in one revision, in fixed field order and numeric array order.
 * The index in this result identifies an occurrence, even for repeated IDs.
 * Only schema keys and array indexes enter the JSON Pointers. IDs stay opaque.
 */
export function recordReferences(record: CanonicalRecord | AdmissionRecord): readonly Reference[] {
  const links: Reference[] = [];
  function subject(field: string, id: string | undefined) {
    if (typeof id === "string") links.push({ field, kind: "subject", id });
  }
  function revision(field: string, id: string | undefined) {
    if (typeof id === "string") links.push({ field, kind: "revision", id });
  }
  function endpoint(path: string, end: LineageEndpoint) {
    if (end?.kind === "model") subject(`${path}/modelId`, end.modelId);
    if (end?.kind === "model-version") subject(`${path}/modelVersionId`, end.modelVersionId);
  }
  function artifactPin(path: string, pin: ArtifactPin) {
    subject(`${path}/artifactId`, pin?.artifactId);
    revision(`${path}/artifactRevisionId`, pin?.artifactRevisionId);
  }

  if ("collectionId" in record) {
    if ("previousRevisionId" in record) revision("/previousRevisionId", record.previousRevisionId);
    for (const ref of admissionReferences(record)) {
      subject(ref.field, ref.id);
      if (ref.revisionField) revision(ref.revisionField, ref.revisionId);
    }
    return links;
  }
  if (record.recordType !== "change" && record.recordType !== "intake-disposition" && record.recordType !== "finding") {
    revision("/previousRevisionId", record.previousRevisionId);
  }
  if (record.recordType === "package-manifest" || record.recordType === "completeness-assessment") {
    subject("/revisionContext/sourceId", record.revisionContext?.sourceId);
    subject("/revisionContext/time/sourceId", record.revisionContext?.time?.sourceId);
  }

  switch (record.recordType) {
    case "model":
    case "model-version":
    case "artifact":
      if (record.recordType === "model-version" && record.modelId !== "unresolved") {
        subject("/modelId", record.modelId);
      }
      each(record.sources, (s, i) => subject(`/sources/${i}/sourceId`, s.sourceId));
      if (record.recordType === "artifact") {
        each(record.memberships, (m, i) => {
          subject(`/memberships/${i}/modelVersionId`, m.modelVersionId);
          subject(`/memberships/${i}/sourceId`, m.sourceId);
        });
        each(record.acquisitions, (a, i) => subject(`/acquisitions/${i}/sourceId`, a.sourceId));
        each(record.derivedFrom, (edge, i) => {
          subject(`/derivedFrom/${i}/artifactId`, edge.artifactId);
          subject(`/derivedFrom/${i}/sourceId`, edge.sourceId);
        });
      }
      break;
    case "source":
      subject("/assertedIdentity/assertedBy", record.assertedIdentity?.assertedBy);
      subject("/verifiedIdentity/verifiedBy", record.verifiedIdentity?.verifiedBy);
      each(record.controlEvidence, (e, i) => subject(`/controlEvidence/${i}/assertedBy`, e.assertedBy));
      each(record.affiliations, (a, i) => {
        subject(`/affiliations/${i}/sourceId`, a.sourceId);
        subject(`/affiliations/${i}/assertedBy`, a.assertedBy);
      });
      break;
    case "release-assertion":
    case "lineage-assertion":
      subject("/sourceId", record.sourceId);
      subject("/assertedAt/sourceId", record.assertedAt?.sourceId);
      if (record.recordType === "release-assertion") {
        subject("/eventTime/sourceId", record.eventTime?.sourceId);
        subject("/modelVersionId", record.modelVersionId);
        each(record.artifactIds, (id, i) => subject(`/artifactIds/${i}`, id));
      } else {
        endpoint("/child", record.child);
        each<LineageEndpoint>(record.parents, (parent, i) => endpoint(`/parents/${i}`, parent));
      }
      break;
    case "package-manifest":
      subject("/sourceId", record.sourceId);
      if (record.version?.kind === "resolved") subject("/version/modelVersionId", record.version.modelVersionId);
      each(record.components, (component, i) => {
        subject(`/components/${i}/sourceId`, component.sourceId);
        if (component.reference?.kind === "resolved") {
          subject(`/components/${i}/reference/artifactId`, component.reference.artifactId);
        }
      });
      break;
    case "completeness-assessment":
      subject("/manifest/manifestId", record.manifest?.manifestId);
      revision("/manifest/manifestRevisionId", record.manifest?.manifestRevisionId);
      subject("/assessor/sourceId", record.assessor?.sourceId);
      subject("/assessedAt/sourceId", record.assessedAt?.sourceId);
      break;
    case "occurrence":
    case "transformation":
      if (record.recordType === "occurrence") {
        artifactPin("/artifact", record.artifact);
        subject("/originSourceId", record.originSourceId);
        for (const field of ["location", "capture"] as const) {
          const context = record[field];
          if (context?.state === "known") subject(`/${field}/sourceId`, context.sourceId);
        }
      } else {
        each(record.inputs, (input, i) => {
          if (input.kind === "exact") artifactPin(`/inputs/${i}/pin`, input.pin);
        });
        artifactPin("/output", record.output);
        each(record.occurrences, (pin, i) => {
          subject(`/occurrences/${i}/occurrenceId`, pin.occurrenceId);
          revision(`/occurrences/${i}/occurrenceRevisionId`, pin.occurrenceRevisionId);
        });
        for (const field of ["tool", "toolVersion", "implementation", "configuration", "actor"] as const) {
          const context = record[field];
          if (context?.state === "known") subject(`/${field}/sourceId`, context.sourceId);
        }
      }
      subject("/attribution/sourceId", record.attribution?.sourceId);
      subject("/time/sourceId", record.time?.sourceId);
      break;
    case "change":
      revision("/targetRevisionId", record.targetRevisionId);
      revision("/replacementRevisionId", record.replacementRevisionId);
      each(record.evidenceRevisionIds, (id, i) => revision(`/evidenceRevisionIds/${i}`, id));
      subject("/sourceId", record.sourceId);
      subject("/assertedAt/sourceId", record.assertedAt?.sourceId);
      break;
    case "intake-disposition":
    case "finding":
      subject("/manifest/manifestId", record.manifest?.manifestId);
      revision("/manifest/manifestRevisionId", record.manifest?.manifestRevisionId);
      if (record.recordType === "intake-disposition" && record.schemaVersion === "2") {
        each(record.partRevisionIds, (id, i) => revision(`/partRevisionIds/${i}`, id));
      }
      // A Finding's links and scope are not pointers. Links may name findings
      // that are sealed or unknown, and the scope repeats the manifest subject.
      if (record.recordType === "finding" && record.finding?.assessor?.kind === "source") {
        subject("/finding/assessor/sourceId", record.finding.assessor.sourceId);
      }
      break;
    default:
      record satisfies never;
  }
  return links;
}

interface AdmissionReference {
  field: string;
  type: CanonicalRecord["recordType"] | AdmissionRecord["recordType"];
  id: string;
  revisionId?: import("./contracts.js").RevisionId;
  revisionField?: string;
  entryKeys?: readonly string[];
}

const targets = {
  candidateId: "archive-candidate", policyId: "admission-policy", reviewId: "admission-review",
  decisionId: "admission-decision", admissionAssessmentId: "admission-assessment",
  determinationId: "access-determination", reassessmentId: "admission-reassessment",
  intakeId: "intake-disposition", manifestId: "package-manifest", findingId: "finding",
  sourceId: "source", modelId: "model", modelVersionId: "model-version", releaseAssertionId: "release-assertion",
} as const;

/** Walk a validated admission record. Only named pin fields and resolved
 * identities link to stored rows. Evidence handles and capabilities are opaque. */
export function admissionReferences(record: AdmissionRecord): AdmissionReference[] {
  const refs: AdmissionReference[] = [];
  function visit(value: unknown, path: string, archiveClass?: unknown): void {
    if (!value || typeof value !== "object") return;
    const node = value as Record<string, unknown>;
    // Archive text is canonicalized before it reaches either index. Keep direct
    // projections of the same record in the same order too; array positions
    // remain numeric, including positions beyond nine.
    const entries = Object.entries(node);
    if (!Array.isArray(value)) entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    for (const [key, child] of entries) {
      const field = path + "/" + key;
      if (typeof child === "object") {
        visit(child, field, node.archiveClass ?? key);
        continue;
      }
      if (typeof child !== "string") continue;
      if (!path && key === ADMISSION_SUBJECT_FIELDS[record.recordType]) continue;
      if (key === "recordId" && node.kind === "record") {
        refs.push({ field, type: node.recordType as CanonicalRecord["recordType"], id: child,
          revisionId: node.revisionId as AdmissionReference["revisionId"], revisionField: path + "/revisionId" });
      } else if (key === "archiveRecordId" || Object.hasOwn(targets, key)) {
        const type = key === "archiveRecordId"
          ? (archiveClass === "core" || path.endsWith("/core/archiveRecord") ? "core-archive-record" : "registry-archive-record")
          : targets[key as keyof typeof targets];
        const pin = key.slice(0, -2) + "RevisionId";
        const entryKeys = key === "manifestId" ? (node.entryKeys as string[] | undefined)
          ?? (typeof node.entryKey === "string" ? [node.entryKey] : undefined) : undefined;
        refs.push({ field, type, id: child, entryKeys, ...(node[pin] ? {
          revisionId: node[pin] as AdmissionReference["revisionId"], revisionField: path + "/" + pin,
        } : {}) });
      }
    }
  }
  visit(record, "");
  return refs;
}
