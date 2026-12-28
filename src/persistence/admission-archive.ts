import { accessScopes } from "../admission/current.js";
import {
  effectiveDisposition, sameArtifactScope, type AccessDeterminationRecord, type AdmissionDecisionRecord,
  type AdmissionPolicyRecord, type AdmissionReassessmentRecord, type AdmissionRecord, type ArchiveCandidateRecord,
} from "../contracts/canonical/admission.js";
import {
  checkAdmissionLinks, isAdmissionType, type AdmissionRevision, type StoreRow,
} from "./admission-store.js";
import { PersistenceError, type LedgerEntry } from "./contracts.js";
import { canonicalDigest, canonicalize } from "./jcs.js";

function valid(condition: unknown): asserts condition {
  if (!condition) throw new PersistenceError("archive-invalid", "Invalid admission history");
}

/** A decision may cite only a reassessment opened for the exact decision it follows.
 * The writer and the archive verifier share this rule. */
export function reassessesPrior(prior: NonNullable<AdmissionDecisionRecord["prior"]>,
  request: StoreRow["record"] | undefined): request is AdmissionReassessmentRecord {
  return request?.recordType === "admission-reassessment"
    && request.reassessmentId === prior.reassessment?.reassessmentId
    && request.decision.decisionId === prior.decisionId
    && request.decision.decisionRevisionId === prior.decisionRevisionId;
}

export function admissionRow(row: StoreRow): row is AdmissionRevision {
  return isAdmissionType(row.recordType);
}

// Only public facts can be checked here. In particular, a valid archive says
// nothing about the presence, number or justification of withheld Findings.
function checkDecision(record: AdmissionDecisionRecord, candidate: ArchiveCandidateRecord,
  policy: AdmissionPolicyRecord, history: ReadonlyMap<string, StoreRow>,
  findings: ReadonlyMap<string, Set<string>>, current: AccessDeterminationRecord | undefined,
  revisions: readonly StoreRow[], receipts: ReadonlyMap<string, LedgerEntry>): void {
  const d = effectiveDisposition(record);
  const classes = new Set(policy.archiveClasses);
  if ("considered" in d) valid(d.considered.every(c => classes.has(c)));
  if ("registry" in d) valid(classes.has("historical-registry"));
  if (d.outcome === "withdrawn") valid(candidate.submittedBy.actorId === record.authority.actorId);
  if (!("core" in d)) return;

  const { intake, scope, access, incompleteCoverage } = d.core;
  valid(classes.has("core") && current?.revisionId === access.determinationRevisionId
    && current.result === "allowed" && (!candidate.intake || canonicalize(candidate.intake) === canonicalize(intake)));
  const clauses = new Map(policy.clauses.map(c => [c.clauseKey, c.kind]));
  valid(incompleteCoverage.every(g => clauses.get(g.clauseKey) === "permits-incomplete-coverage"));
  if (d.outcome === "partial") {
    valid(clauses.get(d.permittedBy) === "permits-partial"
      && d.exclusions.every(e => clauses.get(e.clauseKey) === "excludes-entries"));
  }

  const row = history.get(intake.intakeRevisionId);
  valid(row && row.record.recordType === "intake-disposition");
  const disposition = row.record;
  const parts = disposition.schemaVersion === "2" ? disposition.partRevisionIds : [disposition.manifest.manifestRevisionId];
  const receipt = receipts.get(row.operationRef);
  valid(receipt?.type === "records.create");
  const remaining = new Map<string, Map<string, boolean>>();
  const citations = new Set<string>(record.findings.map(f => f.findingRevisionId));
  const gaps = new Set<string>(incompleteCoverage.map(g => g.findingRevisionId));
  let count = 0;
  let previousPart = 0;
  for (const id of parts) {
    const page = history.get(id);
    valid(page && page.sequence < row.sequence && (!previousPart || page.sequence === previousPart + 1));
    previousPart = page.sequence;
    const part = page.record;
    const operation = receipts.get(page.operationRef);
    valid(operation?.type === "records.create" && operation.actorId === receipt.actorId
      && operation.capabilityId === receipt.capabilityId);
    valid(part.recordType === "package-manifest" && part.basis === "intake-observed"
      && ["unknown", "public"].includes(part.disclosure.classification) && !part.disclosure.restrictions);
    if (id === parts[0]) {
      const source = revisions[page.sequence - 2];
      valid(part.manifestId === disposition.manifest.manifestId && source?.recordType === "source"
        && source.subjectId === part.sourceId && source.operationRef === page.operationRef);
    }
    valid(page.operationRef === row.operationRef ? disposition.schemaVersion === "1"
      : page.operationRef === "part:" + canonicalDigest([row.operationRef, id]));
    // Only Findings already public at this point in the ledger belong here.
    // Later releases of sealed observations cannot invalidate the old decision.
    for (const revision of findings.get(id) ?? []) {
      const published = history.get(revision)?.record;
      valid(published?.recordType === "finding" && published.manifest.manifestId === part.manifestId
        && citations.delete(revision));
      const { result, scope } = published.finding;
      if (result.kind === "assessment" && (result.conclusion === "Scanner reported incomplete coverage of this file."
        || scope.coverage.endsWith(" completed files listed"))) valid(gaps.has(revision));
    }
    const entries = new Map<string, boolean>();
    for (const component of part.components) {
      count++;
      valid(component.entryKey === "file-" + count && component.sourceId === part.sourceId);
      entries.set(component.entryKey, component.presence === "present");
    }
    remaining.set(id, entries);
  }
  valid(!citations.size);
  if (scope.kind === "complete-intake") {
    valid(disposition.schemaVersion === "2" && canonicalize(scope.intake) === canonicalize(intake)
      && canonicalize(scope.manifest) === canonicalize(disposition.manifest)
      && scope.partsDigest === disposition.partsDigest && scope.partCount === parts.length && scope.entryCount === count);
    for (const entries of remaining.values()) valid([...entries.values()].every(Boolean));
  } else {
    for (const pin of scope.manifests) {
      const entries = remaining.get(pin.manifestRevisionId);
      for (const key of pin.entryKeys) valid(entries?.get(key) && entries.delete(key));
    }
    if (d.outcome === "partial") {
      for (const e of d.exclusions) valid(remaining.get(e.manifestRevisionId)?.delete(e.entryKey));
    }
    for (const entries of remaining.values()) valid(entries.size === 0);
  }
}

/** Consume complete operations, never resolving a historical pin against a
 * later operation. Only the reciprocal decision/archive links need the batch. */
export function admissionHistory(revisions: readonly StoreRow[]) {
  const history = new Map<string, StoreRow>();
  const receipts = new Map<string, LedgerEntry>();
  const heads = new Map<string, StoreRow>();
  const findings = new Map<string, Set<string>>();
  const policies = new Map<string, AdmissionPolicyRecord[]>();
  const decisions = new Map<string, AdmissionDecisionRecord>();
  const scopes = accessScopes();
  const determinations = new Map<string, Map<string, AccessDeterminationRecord>>();

  function verify(op: LedgerEntry, rows: readonly AdmissionRevision[]) {
    const batch = new Map<string, AdmissionRecord>();
    for (const row of rows) {
      valid(!heads.has(row.revisionId) && row.record.collectionId === rows[0].record.collectionId);
      batch.set(row.revisionId, row.record);
    }
    const records = [...batch.values()];
    const decisionsHere = records.filter(r => r.recordType === "admission-decision");
    valid(decisionsHere.length <= 1);
    const decision = decisionsHere[0];
    const access = determinations.get(rows[0].record.collectionId) ?? new Map<string, AccessDeterminationRecord>();
    for (const record of records) {
      checkAdmissionLinks(batch, record, history, heads);
      for (const [id] of JSON.stringify(record).matchAll(/urn:tessera:finding:[a-f0-9-]{36}/g)) {
        valid(heads.get(id)?.recordType === "finding");
      }
      const authority = "authority" in record ? record.authority :
        "submittedBy" in record ? record.submittedBy : "requestedBy" in record ? record.requestedBy : undefined;
      if (authority) valid(authority.actorId === op.actorId && authority.capabilityId === op.capabilityId);
      if ("previousRevisionId" in record && record.previousRevisionId) {
        const previous = history.get(record.previousRevisionId)?.record;
        valid(previous && "collectionId" in previous && previous.collectionId === record.collectionId);
      }
      if ("policy" in record) {
        const published = policies.get(record.collectionId);
        const effective = published?.findLast(p => Date.parse(p.effectiveFrom) <= Date.parse(op.committedAt));
        valid(effective?.revisionId === record.policy.policyRevisionId);
      }
      if ("candidate" in record) {
        valid(heads.get(record.candidate.candidateId)?.revisionId === record.candidate.candidateRevisionId);
        if (decision) valid(canonicalize(record.candidate) === canonicalize(decision.candidate));
      }
      switch (record.recordType) {
        case "admission-policy": {
          valid(rows.length === 1);
          const published = policies.get(record.collectionId) ?? [];
          published.push(record);
          policies.set(record.collectionId, published);
          break;
        }
        case "archive-candidate":
          valid(rows.length === 1);
          break;
        case "access-determination": {
          valid(rows.length === 1);
          const key = scopes.key(record.scope);
          valid(key);
          const prior = access.get(key);
          valid(prior?.revisionId === record.previousDetermination?.determinationRevisionId
            && (!prior || sameArtifactScope(prior.scope, record.scope)));
          access.set(key, record);
          determinations.set(record.collectionId, access);
          break;
        }
        case "admission-reassessment":
          valid(rows.length === 1 && decisions.get(record.candidate.candidateId)?.revisionId === record.decision.decisionRevisionId);
          break;
        case "admission-decision": {
          valid(decisions.get(record.candidate.candidateId)?.revisionId === record.prior?.decisionRevisionId);
          if (record.prior?.reassessment) {
            valid(reassessesPrior(record.prior,
              history.get(record.prior.reassessment.reassessmentRevisionId)?.record));
          }
          const candidate = heads.get(record.candidate.candidateId)?.record;
          const policy = history.get(record.policy.policyRevisionId)?.record;
          valid(candidate?.recordType === "archive-candidate" && policy?.recordType === "admission-policy");
          const d = effectiveDisposition(record);
          const key = "core" in d ? scopes.key(d.core.scope) : undefined;
          checkDecision(record, candidate, policy, history, findings,
            key ? access.get(key) : undefined, revisions, receipts);
          decisions.set(candidate.candidateId, record);
          break;
        }
        case "core-archive-record":
        case "registry-archive-record":
          valid(decision && record.decision.decisionRevisionId === decision.revisionId);
          break;
        case "admission-review":
        case "admission-assessment":
          break;
      }
    }
  }

  return (op: LedgerEntry, rows: readonly StoreRow[]) => {
    if (rows.some(admissionRow)) {
      valid(rows.every(admissionRow));
      verify(op, rows);
    }
    receipts.set(op.operationRef, op);
    for (const row of rows) {
      if (row.record.recordType === "finding") {
        const id = row.record.manifest.manifestRevisionId;
        const published = findings.get(id) ?? new Set<string>();
        published.add(row.revisionId);
        findings.set(id, published);
      }
      scopes.observe(row, history);
      history.set(row.revisionId, row);
      heads.set(row.subjectId, row);
    }
  };
}
