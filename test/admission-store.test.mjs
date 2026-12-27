import assert from "node:assert/strict";
import test from "node:test";
import { projectIntake } from "../dist/intake/projection.js";
import { createAuthorizer } from "../dist/persistence/authz.js";
import { createOperations } from "../dist/persistence/operations.js";
import { createArchiveService } from "../dist/persistence/export.js";
import { canonicalDigest, canonicalize, sha256Hex } from "../dist/persistence/jcs.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { openPostgresStore } from "../dist/persistence/postgres/index.js";
import { openPglite } from "./support/persistence/pglite.mjs";
import { admissionReader, admissionSubjectIdOf, appendAdmissionRecords } from "../dist/persistence/admission-store.js";
import { ARCHIVE_FILES, ARCHIVE_FORMAT, ARCHIVE_VERSION, subjectIdOf, SUBJECT_FIELDS } from "../dist/persistence/contracts.js";

const id = (kind, n) => `urn:tessera:${kind}:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rev = (n) => id("revision", n);
const AT = "2026-03-01T10:00:00.000Z";
const COLLECTION = id("collection", 1);

const authority = (action, actorId = "curator-1") => ({ actorId, capabilityId: "cap-1", action, basis: "Charter, section 2." });
const PUBLIC = { classification: "public" };
const candidate = { candidateId: id("archive-candidate", 1), candidateRevisionId: rev(1) };
const policyUse = (...clauseKeys) => ({
  policyId: id("admission-policy", 1), policyRevisionId: rev(3), policyVersion: "2026.1",
  clauseKeys: clauseKeys.length ? clauseKeys : ["core.significance"],
});
const evidence = (n = 1) => ({ kind: "evidence", evidenceId: id("evidence", n) });
const access = { determinationId: id("access-determination", 1), determinationRevisionId: rev(4), result: "allowed" };
const publicDownload = {
  action: "public-download", trigger: "core-admission", appliesTo: "admitted-scope-only", furtherApproval: "none",
};
const entries = (entryKeys = ["file-1", "file-2"]) => ({
  kind: "entries", description: "Release files as observed at intake.", manifests: [{ ...manifest(), entryKeys }],
});
const corePin = { archiveRecordId: id("archive-record", 1), archiveRecordRevisionId: rev(5) };
const registryPin = { archiveRecordId: id("archive-record", 2), archiveRecordRevisionId: rev(6) };
const files = { retained: false, state: "unavailable", statement: "Tessera holds no files for this release." };
const registryScope = { description: "Publication history of the 2019 release.", limitations: ["No original file was found."] };

const coreBody = (changes = {}) => ({
  archiveRecord: corePin, intake, scope: entries(), access, publicDownload, incompleteCoverage: [], ...changes,
});
const registryBody = (changes = {}) => ({ archiveRecord: registryPin, scope: registryScope, files, ...changes });
const decision = (disposition, changes = {}) => {
  return {
    schemaVersion: "1", recordType: "admission-decision", decisionId: id("admission-decision", 1), revisionId: rev(10),
    collectionId: COLLECTION, candidate, disposition, scope: "The 2024 release as uploaded.",
    authority: authority("admission.decide"),
    policy: policyUse(),
    rationale: "Documents an early use of the technique.", evidence: [evidence()], findings: [], uncertainty: [],
    conflicts: [], assessments: [], reviews: [], recusals: [], conditions: [], decidedAt: AT, disclosure: PUBLIC, ...changes,
  };
};
const determination = (result = "allowed", changes = {}) => ({
  schemaVersion: "1", recordType: "access-determination", determinationId: id("access-determination", 1), revisionId: rev(4),
  collectionId: COLLECTION, action: "public-download", scope: entries(), result,
  basis: { grounds: ["rights"], statement: "The publisher's written grant covers these files.", evidence: [evidence()] },
  authority: authority("access.determine", "access-1"),
  conditions: result === "restricted" ? ["Available only after the embargo."] : [],
  findings: [], uncertainty: result === "unknown" ? ["No grant or restriction was found."] : [],
  notDetermined: ["redistribution", "mirroring", "modification", "execution"], determinedAt: AT, disclosure: PUBLIC, ...changes,
});

const link = (relation, archiveClass, archiveRecord) => ({ relation, archiveClass, archiveRecord });
const coreRecord = (outcome = "core", changes = {}) => ({
  schemaVersion: "1", recordType: "core-archive-record", archiveRecordId: corePin.archiveRecordId,
  revisionId: corePin.archiveRecordRevisionId, collectionId: COLLECTION, archiveClass: "core",
  decision: { decisionId: id("admission-decision", 1), decisionRevisionId: rev(10), outcome },
  candidate, policy: policyUse(),
  subject: { kind: "resolved", modelId: id("model", 1), modelVersionId: id("model-version", 1) },
  intake, scope: entries(),
  coverage: { kind: "stated-scope" },
  access, publicDownload, incompleteCoverage: [],
  links: outcome === "both" ? [link("dual-representation", "historical-registry", registryPin)] : [],
  doesNotImply: ["rights", "authenticity", "integrity", "safety", "preservation", "retrievability"],
  createdAt: AT, disclosure: PUBLIC, ...changes,
});
const registryRecord = (outcome = "registry", changes = {}) => ({
  schemaVersion: "1", recordType: "registry-archive-record", archiveRecordId: registryPin.archiveRecordId,
  revisionId: registryPin.archiveRecordRevisionId, collectionId: COLLECTION, archiveClass: "historical-registry",
  decision: { decisionId: id("admission-decision", 1), decisionRevisionId: rev(10), outcome },
  candidate, policy: policyUse(), subject: { kind: "unresolved", description: "An unnamed 2019 checkpoint." },
  scope: registryScope, files, links: outcome === "both" ? [link("dual-representation", "core", corePin)] : [],
  doesNotImply: ["file-possession", "file-availability", "rights", "authenticity", "integrity", "safety"],
  createdAt: AT, disclosure: PUBLIC, ...changes,
});

const policy = (changes = {}) => ({
  schemaVersion: "1", recordType: "admission-policy", policyId: id("admission-policy", 1), revisionId: rev(3),
  collectionId: COLLECTION, policyVersion: "2026.1", title: "Tessera Core admission policy",
  archiveClasses: ["core", "historical-registry"],
  clauses: [
    { clauseKey: "core.significance", kind: "criterion", statement: "Documents a stage of model evolution." },
    { clauseKey: "core.partial-ok", kind: "permits-partial", statement: "A stated part may be admitted." },
  ],
  publishedBy: { actorId: "governance-1", basis: "Charter, section 1." }, effectiveFrom: AT, ...changes,
});
const candidateRecord = (changes = {}) => ({
  schemaVersion: "1", recordType: "archive-candidate", candidateId: candidate.candidateId, revisionId: rev(1),
  collectionId: COLLECTION, proposedClasses: ["core"], subject: { kind: "unresolved", description: "Upload of unknown lineage." },
  proposedScope: "All uploaded files.", submittedBy: authority("admission.submit", "submitter-1"),
  evidence: [], openQuestions: ["Who published it?"], submittedAt: AT, disclosure: PUBLIC, ...changes,
});
const assessment = (changes = {}) => ({
  schemaVersion: "1", recordType: "admission-assessment", admissionAssessmentId: id("admission-assessment", 1), revisionId: rev(20),
  collectionId: COLLECTION, candidate, policy: policyUse(), considered: ["core"], scope: "The uploaded release.",
  evaluation: {
    kind: "eligibility", outcome: "eligible-core",
    criteria: [{ clauseKey: "core.significance", result: "met", note: "Cited in later work." }],
  },
  assessedBy: { actorId: "assessor-1", basis: "Assigned by the curator." }, rationale: "Meets the baseline.",
  evidence: [evidence()], findings: [], uncertainty: [], assessedAt: AT, disclosure: PUBLIC, ...changes,
});
const review = (changes = {}) => ({
  schemaVersion: "1", recordType: "admission-review", reviewId: id("admission-review", 1), revisionId: rev(30),
  collectionId: COLLECTION, candidate, policy: policyUse(), considered: ["core"], scope: "The uploaded release.",
  reviewers: [{ actorId: "curator-1", disclosedConflict: "Once cited the paper." }],
  recordedBy: { actorId: "clerk-1", basis: "Review secretary." },
  assessments: [{ admissionAssessmentId: id("admission-assessment", 1), admissionAssessmentRevisionId: rev(20) }],
  evidence: [evidence()], findings: [], uncertainty: ["Publisher identity is disputed."],
  conflicts: [{ description: "Two accounts claim the release.", evidence: [evidence(1), evidence(2)], effect: "Does not affect the files." }],
  missingInformation: ["Training data."], dissent: ["One reviewer preferred the registry."], recusals: [],
  conclusion: { recommends: "core", rationale: "Significant and complete." }, conditions: [], reviewedAt: AT, disclosure: PUBLIC, ...changes,
});
const reassessment = (changes = {}) => ({
  schemaVersion: "1", recordType: "admission-reassessment", reassessmentId: id("admission-reassessment", 1), revisionId: rev(40),
  collectionId: COLLECTION, candidate, decision: { decisionId: id("admission-decision", 1), decisionRevisionId: rev(10) },
  trigger: "new-evidence", requestedBy: authority("admission.submit", "submitter-1"), reason: "The files were recovered.",
  evidence: [evidence()], effectOnPriorDecision: "none", openedAt: AT, disclosure: PUBLIC, ...changes,
});


const { publicRecords } = projectIntake({
  path: "inputs", scannerVersion: "scanner-1", policyDigest: canonicalDigest("policy"),
  operationRef: "inspection", timestamp: AT, outcome: "observed",
  files: [1, 2].map(n => ({ path: n + ".txt", size: n, sha256: canonicalDigest(n), findings: [], incomplete: false })),
});
const [, part, disposition] = publicRecords;
const manifest = () => ({ manifestId: part.manifestId, manifestRevisionId: part.revisionId });
const intake = { intakeId: disposition.intakeId, intakeRevisionId: disposition.revisionId };

// A fully rehashed generic records.create archive must not manufacture a decision.
function forgedArchive(record, actor, grant) {
  const operationRef = "forged";
  const meta = { actorId: actor.id, capabilityId: grant.id, operationRef, sequence: 1 };
  const subjectId = admissionSubjectIdOf(record);
  const target = { recordType: record.recordType, subjectId, revisionId: record.revisionId, previousRevisionId: null };
  const request = { operationRef, type: "records.create", evidenceRef: null,
    records: [record], expectedHeads: { [subjectId]: null } };
  const rows = [
    { ...target, sequence: 1, operationRef, record, sha256: canonicalDigest(record) },
    { ...meta, type: request.type, revisions: [target], events: { first: 1, last: 1 }, committedAt: AT,
      requestDigest: canonicalDigest({ actorId: actor.id, request }) },
    { ...meta, target, type: "record.created", at: AT, outcome: "succeeded", evidenceRef: null },
  ];
  const files = Object.fromEntries(ARCHIVE_FILES.map((name, i) => [name, canonicalize(rows[i]) + "\n"]));
  const manifest = { format: ARCHIVE_FORMAT, version: ARCHIVE_VERSION,
    counts: { revisions: 1, operations: 1, events: 1, subjects: 1 },
    files: ARCHIVE_FILES.map(name => ({ name, lines: 1, bytes: Buffer.byteLength(files[name]), sha256: sha256Hex(files[name]) })) };
  return { manifest: canonicalize(manifest) + "\n", files };
}

for (const [name, open] of [
  ["memory", createMemoryStore],
  ["postgres", async () => openPostgresStore({ client: await openPglite(), ownsClient: true })],
]) test(name + " admission history, pins and atomic writes", async t => {
  const store = await open();
  t.after(() => store.close());
  assert.equal(Object.keys(SUBJECT_FIELDS).length, 13);
  const write = (...records) => store.transact(tx => appendAdmissionRecords(tx, "op-" + records[0].revisionId, records));
  const read = id => store.read(r => admissionReader(r).revision(id));
  const subject = candidateRecord().subject;
  const records = [
    policy(), candidateRecord({ proposedClasses: ["core", "historical-registry"], intake }),
    assessment(), review(), determination(),
    decision({ outcome: "both", core: coreBody(), registry: registryBody() }),
    coreRecord("both", { subject }), registryRecord("both", { subject }), reassessment(),
  ];
  const actor = { id: "editor" };
  const grant = { id: "edit", actorId: actor.id, recordTypes: "*", actions: ["records.create", "records.revise"] };
  const api = createOperations({ store, authorizer: createAuthorizer([grant]), clock: () => AT });
  for (const record of records) {
    for (const type of grant.actions) {
      const result = await api.write(actor, grant, { type, operationRef: "forge", records: [record],
        expectedHeads: { [admissionSubjectIdOf(record)]: null } });
      assert.notEqual(result.status, "succeeded");
    }
  }
  const backup = { ...grant, actions: ["archive.import"] };
  const archive = createArchiveService({ store, authorizer: createAuthorizer([backup]), clock: () => AT });
  const result = await archive.importArchive(actor, backup, forgedArchive(records[5], actor, backup));
  assert.equal(result.error.code, "archive-invalid");
  assert.equal(await read(rev(10)), null);
  await store.transact(tx => tx.appendRevisions(publicRecords.map((record, i) => ({
    sequence: i + 1, recordType: record.recordType, subjectId: subjectIdOf(record), revisionId: record.revisionId,
    previousRevisionId: null, operationRef: "inspection", sha256: canonicalDigest(record), record,
  }))));
  await assert.rejects(write(assessment()), { code: "invalid-record" });
  await write(...records.slice(0, 2));
  for (const changes of [
    { collectionId: id("collection", 2) }, { candidate: { ...candidate, candidateRevisionId: rev(3) } },
    { policy: { ...policyUse(), policyVersion: "other" } }, { findings: [ { findingId: id("finding", 1),
      findingRevisionId: rev(88), concern: "security", treatment: "Reviewed." } ] },
  ]) await assert.rejects(write(assessment(changes)), { code: "invalid-record" });
  await assert.rejects(write(records[5]), { code: "invalid-record" });
  await assert.rejects(store.transact(async tx => {
    await appendAdmissionRecords(tx, "abort", records.slice(2));
    throw Error("rollback");
  }), /rollback/);
  assert.equal(await read(rev(20)), null);
  const rows = await write(...records.slice(2));
  await assert.rejects(store.transact(tx => tx.appendRevisions([{ ...rows[0], sequence: rows.at(-1).sequence + 1,
    revisionId: rev(99) }])), { code: "integrity" });
  for (const record of records) {
    const row = await read(record.revisionId);
    assert.deepEqual(row.record, record);
    assert.equal(row.subjectId, admissionSubjectIdOf(record));
    assert.equal(row.sha256, canonicalDigest(record));
    row.record.collectionId = "changed";
    assert.deepEqual((await read(record.revisionId)).record, record);
  }
  await assert.rejects(write(review({ revisionId: rev(90) })), { code: "stale-revision" });
  await assert.rejects(write(registryRecord("registry", { archiveRecordId: corePin.archiveRecordId,
    revisionId: rev(91) })), { code: "stale-revision" });
  const revise = n => write(policy({ policyVersion: "next", revisionId: rev(n), previousRevisionId: rev(3),
    revisionReason: "New terms." }));
  const race = await Promise.allSettled([revise(60), revise(61)]);
  assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(race.find(r => r.status === "rejected").reason.code, "stale-revision");
  assert.deepEqual((await read(rev(3))).record, policy());
  await write(candidateRecord({ revisionId: rev(70), previousRevisionId: rev(1), revisionReason: "Clarification." }));
  assert.deepEqual((await read(rev(1))).record, records[1]);
});
