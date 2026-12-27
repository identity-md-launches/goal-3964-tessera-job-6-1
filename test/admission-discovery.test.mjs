import assert from "node:assert/strict";
import test from "node:test";
import { projectIntake } from "../dist/intake/projection.js";
import { canonicalDigest } from "../dist/persistence/jcs.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { openPostgresStore } from "../dist/persistence/postgres/index.js";
import { openPglite } from "./support/persistence/pglite.mjs";
import { admissionSubjectIdOf, appendAdmissionRecords, STORE_SUBJECT_FIELDS } from "../dist/persistence/admission-store.js";
import { subjectIdOf, SUBJECT_FIELDS } from "../dist/persistence/contracts.js";
import { discoverStore, prepareDiscovery, projectDiscovery } from "../dist/persistence/discovery.js";
import { recordReferences } from "../dist/persistence/references.js";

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

const query = (store, input) => store.read(reader => discoverStore(reader, input));
const admissionRecords = () => {
  const subject = candidateRecord().subject;
  return [
    policy(), candidateRecord({ proposedClasses: ["core", "historical-registry"], intake }),
    assessment(), review(), determination(),
    decision({ outcome: "both", core: coreBody(), registry: registryBody() }),
    coreRecord("both", { subject }), registryRecord("both", { subject }), reassessment(),
  ];
};

async function seed(store) {
  await store.transact(tx => tx.appendRevisions(publicRecords.map((record, i) => ({
    sequence: i + 1, recordType: record.recordType, subjectId: subjectIdOf(record), revisionId: record.revisionId,
    previousRevisionId: null, operationRef: "inspection", sha256: canonicalDigest(record), record,
  }))));
  const records = admissionRecords();
  const rows = await store.transact(tx => appendAdmissionRecords(tx, "admission-seed", records));
  return { records, rows };
}

test("the type map adds nine admission types without changing generic write types", () => {
  assert.equal(Object.keys(SUBJECT_FIELDS).length, 13);
  assert.equal(Object.keys(STORE_SUBJECT_FIELDS).length, 22);
  for (const record of admissionRecords()) {
    assert.equal(STORE_SUBJECT_FIELDS[record.recordType] in record, true);
    assert.deepEqual(prepareDiscovery({ kind: "type", recordType: record.recordType }).query,
      { kind: "type", recordType: record.recordType });
  }
  assert.throws(() => prepareDiscovery({ kind: "type", recordType: "__proto__" }), { code: "invalid-request" });
  assert.throws(() => prepareDiscovery({ kind: "type", recordType: "sealed-finding" }), { code: "invalid-request" });
});

test("admission links include public pins, not opaque evidence handles, with stable positions", () => {
  const record = decision({ outcome: "both", core: coreBody(), registry: registryBody() }, {
    findings: [{ findingId: id("finding", 1), findingRevisionId: rev(88), concern: "security", treatment: "Reviewed." }],
    evidence: [{ kind: "evidence", evidenceId: id("evidence", 91), withheld: "restricted" }],
  });
  const links = recordReferences(record);
  assert.ok(links.some(link => link.field === "/findings/0/findingId" && link.id === id("finding", 1)));
  assert.ok(links.some(link => link.field === "/findings/0/findingRevisionId" && link.id === rev(88)
    && link.kind === "revision"));
  assert.ok(links.some(link => link.field === "/candidate/candidateRevisionId" && link.id === candidate.candidateRevisionId));
  assert.ok(links.some(link => link.field === "/disposition/core/archiveRecord/archiveRecordRevisionId"
    && link.id === corePin.archiveRecordRevisionId));
  assert.ok(links.every(link => link.id !== id("evidence", 91)));
  const reordered = JSON.parse(JSON.stringify(record), (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).reverse()) : value);
  assert.deepEqual(recordReferences(reordered), links);
  const row = { sequence: 10, subjectId: record.decisionId, revisionId: record.revisionId, record };
  assert.deepEqual(projectDiscovery(row).links.map(({ field, kind, id: target }) => ({ field, kind, id: target })), links);
  const laterDecision = decision({ outcome: "superseded", replacement: { outcome: "registry", registry: registryBody() } }, {
    prior: { decisionId: id("admission-decision", 2), decisionRevisionId: rev(89),
      relation: "supersedes", reason: "The scope changed." },
  });
  assert.ok(recordReferences(laterDecision).some(link => link.field === "/prior/decisionRevisionId"
    && link.kind === "revision" && link.id === rev(89)));
  const laterAccess = determination("denied", { previousDetermination: {
    determinationId: id("access-determination", 2), determinationRevisionId: rev(90), reason: "New evidence.",
  } });
  assert.ok(recordReferences(laterAccess).some(link => link.field === "/previousDetermination/determinationRevisionId"
    && link.kind === "revision" && link.id === rev(90)));
});

for (const [name, open] of [
  ["memory", createMemoryStore],
  ["PGlite", async () => openPostgresStore({ client: await openPglite(), ownsClient: true })],
]) test(name + " discovers all admission records and preserves intake history and linked pins", async t => {
  const store = await open();
  t.after(() => store.close());
  const { records, rows } = await seed(store);
  for (const [i, record] of records.entries()) {
    const type = { kind: "type", recordType: record.recordType };
    const head = { kind: "head", id: admissionSubjectIdOf(record) };
    const revision = { kind: "revision", id: record.revisionId };
    const history = { kind: "history", id: admissionSubjectIdOf(record) };
    for (const input of [type, head, revision, history]) {
      const page = await query(store, input);
      assert.deepEqual(page.items, [rows[i]], name + " " + JSON.stringify(input));
      assert.equal(page.nextCursor, null);
      assert.equal(page.index.indexedThrough, 12);
    }
  }
  const intakeType = await query(store, { kind: "type", recordType: "intake-disposition" });
  assert.equal(intakeType.items.length, 1);
  assert.equal(intakeType.items[0].revisionId, disposition.revisionId);
  assert.equal((await query(store, { kind: "head", id: disposition.intakeId })).items[0].revisionId,
    disposition.revisionId);

  const incoming = { kind: "inbound", targetKind: "revision", id: candidate.candidateRevisionId };
  const links = (await query(store, incoming)).items;
  assert.ok(links.some(link => link.revisionId === records[2].revisionId && link.field === "/candidate/candidateRevisionId"));
  assert.ok(links.some(link => link.revisionId === records[5].revisionId && link.field === "/candidate/candidateRevisionId"));
  const first = await query(store, { ...incoming, limit: 1 });
  assert.ok(first.nextCursor);
  const rest = await query(store, { ...incoming, limit: 100, cursor: first.nextCursor });
  assert.deepEqual([...first.items, ...rest.items], links);
  assert.equal(rest.nextCursor, null);

  const outgoing = { kind: "outbound", targetKind: "revision", id: records[5].revisionId };
  const outbound = (await query(store, outgoing)).items;
  assert.ok(outbound.some(link => link.field === "/disposition/core/archiveRecord/archiveRecordId"
    && link.id === corePin.archiveRecordId));
  assert.ok(outbound.some(link => link.field === "/disposition/registry/archiveRecord/archiveRecordId"
    && link.id === registryPin.archiveRecordId));
  assert.deepEqual((await query(store, { ...outgoing, limit: 1 })).items, outbound.slice(0, 1));
  assert.deepEqual((await query(store, { ...outgoing, cursor: (await query(store, { ...outgoing, limit: 1 })).nextCursor,
    limit: 100 })).items, outbound.slice(1));
  assert.deepEqual((await query(store, { ...outgoing, targetKind: "subject", id: rows[5].subjectId })).items,
    outbound);

  const updated = policy({ revisionId: rev(60), previousRevisionId: rev(3), revisionReason: "Updated clauses.",
    policyVersion: "2026.2" });
  const [revisionRow] = await store.transact(tx => appendAdmissionRecords(tx, "policy-update", [updated]));
  assert.deepEqual((await query(store, { kind: "type", recordType: "admission-policy" })).items, [revisionRow]);
  assert.deepEqual((await query(store, { kind: "head", id: updated.policyId })).items, [revisionRow]);
  const history = { kind: "history", id: updated.policyId };
  const before = await query(store, { ...history, limit: 1 });
  assert.deepEqual(before.items, [rows[0]]);
  assert.deepEqual((await query(store, { ...history, cursor: before.nextCursor })).items, [revisionRow]);
  assert.deepEqual((await query(store, { kind: "revision", id: rev(3) })).items, [rows[0]]);
  assert.equal((await query(store, { kind: "type", recordType: "intake-disposition" })).items.length, 1);
});
