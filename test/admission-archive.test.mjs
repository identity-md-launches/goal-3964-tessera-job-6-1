import assert from "node:assert/strict";
import test from "node:test";
import { readAdmissionIntake } from "../dist/admission/intake.js";
import { canonicalIntakeRequest, intakeRequestDigest } from "../dist/intake/identity.js";
import { createIntakePublication } from "../dist/intake/publication.js";
import { claimIntake } from "../dist/persistence/intake-state.js";
import { privateAdmissionEvidence } from "../dist/persistence/admission-private.js";
import { projectIntake } from "../dist/intake/projection.js";
import { createAuthorizer } from "../dist/persistence/authz.js";
import { createArchiveService, readArchive, restoreArchive } from "../dist/persistence/export.js";
import { canonicalDigest, canonicalize, sha256Hex } from "../dist/persistence/jcs.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { openPostgresStore } from "../dist/persistence/postgres/index.js";
import { openPglite } from "./support/persistence/pglite.mjs";
import { admissionSubjectIdOf } from "../dist/persistence/admission-store.js";
import { ARCHIVE_FILES, ARCHIVE_FORMAT, ARCHIVE_VERSION, subjectIdOf } from "../dist/persistence/contracts.js";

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


const { publicRecords, sealed } = projectIntake({
  embargoUntil: "2027-01-01T00:00:00.000Z", path: "inputs", scannerVersion: "scanner-1", policyDigest: canonicalDigest("policy"),
  operationRef: "inspection", timestamp: AT, outcome: "observed",
  files: [1, 2].map(n => ({ path: n + ".txt", size: n, sha256: canonicalDigest(n), findings: [{ kind: "security", detail: "sealed-marker" }], incomplete: false })),
});
const [, part, disposition] = publicRecords;
const manifest = () => ({ manifestId: part.manifestId, manifestRevisionId: part.revisionId });
const intake = { intakeId: disposition.intakeId, intakeRevisionId: disposition.revisionId };

const actor = { id: "operator" };
const grant = { actorId: actor.id, id: "backup", recordTypes: "*", actions: ["archive.import", "archive.export"] };
const service = store => createArchiveService({ store, authorizer: createAuthorizer([grant]), clock: () => AT });

function batches() {
  const submitted = candidateRecord({ proposedClasses: ["core", "historical-registry"], intake });
  const dual = decision({ outcome: "both", core: coreBody(), registry: registryBody() }, {
    assessments: review().assessments, reviews: [{ reviewId: review().reviewId, reviewRevisionId: rev(30) }],
  });
  const denied = determination("denied", { determinationId: id("access-determination", 2), revisionId: rev(50),
    previousDetermination: { determinationId: access.determinationId, determinationRevisionId: rev(4), reason: "Revoked." } });
  return [
    ["scanner", publicRecords], ["governance-1", [policy()]], ["submitter-1", [submitted]],
    ["access-1", [determination()]],
    ["curator-1", [assessment(), review(), dual, coreRecord("both", { subject: submitted.subject }),
      registryRecord("both", { subject: submitted.subject })]],
    ["submitter-1", [reassessment()]], ["access-1", [denied]],
    ["governance-1", [policy({ revisionId: rev(60), previousRevisionId: rev(3), policyVersion: "2026.2",
      revisionReason: "Updated criteria." })]],
  ];
}

// Independently construct the public receipt and event streams, including for
// malicious inputs. Recompute file hashes even when corrupting a receipt.
function pack(groups, mutate = () => {}) {
  const rows = [], operations = [], events = [];
  const subjects = new Set();
  for (const [actorId, records] of groups) {
    const sequence = operations.length + 1;
    const operationRef = sequence === 1 ? "inspection" : "operation-" + sequence;
    const meta = { actorId, capabilityId: "cap-1", operationRef };
    const type = records[0].previousRevisionId ? "records.revise" : "records.create";
    const first = rows.length + 1;
    const revisions = records.map(record => {
      const subjectId = record.collectionId ? admissionSubjectIdOf(record) : subjectIdOf(record);
      subjects.add(subjectId);
      const target = { subjectId, recordType: record.recordType, revisionId: record.revisionId,
        previousRevisionId: record.previousRevisionId ?? null };
      rows.push({ ...target, record, operationRef, sequence: rows.length + 1, sha256: canonicalDigest(record) });
      events.push({ ...meta, sequence: rows.length, target: { ...target }, at: AT, outcome: "succeeded",
        type: record.previousRevisionId ? "record.revised" : "record.created", evidenceRef: null });
      return target;
    });
    const expectedHeads = Object.fromEntries(revisions.map(r => [r.subjectId, r.previousRevisionId]));
    const request = { operationRef, type, evidenceRef: null, records, expectedHeads };
    operations.push({ ...meta, sequence, type, revisions, committedAt: AT, events: { first, last: rows.length },
      requestDigest: canonicalDigest({ actorId, request }) });
  }
  mutate(rows, operations, events);
  const files = {};
  const entries = ARCHIVE_FILES.map((name, i) => {
    const items = [rows, operations, events][i];
    files[name] = items.map(item => canonicalize(item) + "\n").join("");
    return { name, lines: items.length, bytes: Buffer.byteLength(files[name]), sha256: sha256Hex(files[name]) };
  });
  const counts = { revisions: rows.length, subjects: subjects.size, events: events.length, operations: operations.length };
  return { files, manifest: canonicalize({ format: ARCHIVE_FORMAT, version: ARCHIVE_VERSION, counts, files: entries }) + "\n" };
}

for (const [name, open] of [
  ["memory", createMemoryStore],
  ["PGlite", async () => openPostgresStore({ client: await openPglite(), ownsClient: true })],
]) test(name + " restores all nine admission types and keeps original policy and access pins", async t => {
  const store = await open();
  t.after(() => store.close());
  const archive = pack(batches());
  const api = service(store);
  const result = await api.importArchive(actor, grant, archive);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(await store.transact(tx => privateAdmissionEvidence(tx, rev(10))), null);
  const exported = await api.exportArchive(actor, grant);
  assert.deepEqual(exported.archive, archive);
  assert.ok(sealed.length);
  for (const { payload } of sealed) {
    for (const value of ["sealed-marker", payload.findingId, payload.revisionId]) {
      assert.ok(!JSON.stringify(exported).includes(value));
    }
  }
  const copy = createMemoryStore();
  t.after(() => copy.close());
  const contents = await restoreArchive(copy, exported.archive);
  assert.deepEqual(contents, readArchive(archive));
  await copy.read(async reader => {
    const core = (await reader.revision(rev(5))).record;
    assert.deepEqual(core.access, access);
    assert.deepEqual(core.policy, policyUse());
    assert.equal((await reader.head(policy().policyId)).revisionId, rev(60));
    assert.deepEqual((await reader.revision(disposition.revisionId)).record, disposition);
  });
});

test("rehashed forgeries are rejected before restore", async t => {
  const store = createMemoryStore();
  t.after(() => store.close());
  const invalid = async archive => {
    assert.throws(() => readArchive(archive), { code: "archive-invalid" });
    const result = await service(store).importArchive(actor, grant, archive);
    assert.equal(result.error.code, "archive-invalid");
    assert.equal(await store.read(async r => (await r.counts()).revisions), 0);
  };
  for (const change of [
    groups => { groups[4][0] = "impostor"; },
    groups => { groups[4][1][2].rationale = sealed[0].payload.findingId; },
    groups => { groups[0][1].push(groups.splice(1, 1)[0][1][0]); },
    groups => { groups[4][1][2].authority.capabilityId = "foreign"; },
    groups => { groups[4][1].splice(2, 1); },
    groups => { groups[4][1].pop(); },
    groups => { groups[4][1][3].subject = registryRecord().subject; },
    groups => { groups[4][1][0].collectionId = id("collection", 2); },
    groups => { groups[4][1][1].policy.policyVersion = "wrong"; },
    groups => { groups.splice(4, 0, groups.splice(6, 1)[0]); },
    groups => { groups.splice(4, 0, groups.pop()); },
    groups => { groups[7][1][0].previousRevisionId = rev(99); },
    groups => { groups[4][1].push(groups.pop()[1][0]); },
  ]) {
    const groups = structuredClone(batches());
    change(groups);
    await invalid(pack(groups));
  }
  for (const corrupt of [
    rows => { rows[5].sha256 = "0".repeat(64); },
    (_, ops) => { ops[4].requestDigest = "0".repeat(64); },
    (_, ops) => { ops[4].revisions.reverse(); },
    (_, ops, events) => { events[ops[4].events.first - 1].actorId = "impostor"; },
  ]) await invalid(pack(batches(), corrupt));
});

test("failed commit after admission batches rolls back the entire mixed restore", async t => {
  const store = createMemoryStore();
  t.after(() => store.close());
  const failing = { transact: fn => store.transact(async tx => {
    await fn(tx);
    assert.ok(await tx.revision(rev(5)));
    assert.ok(await tx.operation("operation-5"));
    throw new Error("failed commit");
  }) };
  const archive = pack(batches());
  await assert.rejects(restoreArchive(failing, archive), /failed commit/);
  assert.deepEqual(await store.read(r => r.counts()), { revisions: 0, subjects: 0, events: 0, operations: 0 });
  await restoreArchive(store, archive);
});

test("multipart public intake survives restore without its private embargoed findings", async t => {
  const store = createMemoryStore(), copy = createMemoryStore();
  t.after(() => Promise.all([store.close(), copy.close()]));
  const run = { id: "run", actorId: actor.id, recordTypes: "*", actions: ["intake.run"] };
  const operationRef = "multipart", owner = "scanner";
  const request = { path: "inputs", scannerVersion: "scanner-1", policyDigest: canonicalDigest("policy"),
    embargo: { sealId: "private-set", releaseAt: "2027-01-01T00:00:00.000Z" } };
  const requestDigest = intakeRequestDigest(canonicalIntakeRequest("intake.run",
    { actorId: actor.id, capabilityId: run.id }, request));
  const lease = await store.transact(async tx => {
    await claimIntake(tx, { operationRef, requestDigest, at: AT });
    return claimIntake.lease.acquire(tx, { operationRef, requestDigest, at: AT, owner });
  });
  const files = Array.from({ length: 18 }, (_, i) => ({
    path: String(i), size: i, sha256: canonicalDigest(i), incomplete: i === 0,
    findings: i === 1 ? [{ kind: "security", detail: "private-detail" }] : [],
  }));
  const projection = projectIntake({ ...request, files, operationRef, outcome: "observed", timestamp: AT,
    embargoUntil: request.embargo.releaseAt }, { maxRecordBytes: 2400 });
  assert.ok(projection.continuations?.length);
  assert.ok(projection.sealed.length);
  const api = createIntakePublication({ store, authorizer: createAuthorizer([run]), clock: () => AT });
  const result = await api.publish(actor, run, { ...request, operationRef, projection, owner, fence: lease.lease.fence });
  assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  const { archive } = await service(store).exportArchive(actor, grant);
  await restoreArchive(copy, archive);
  const id = projection.publicRecords[2].revisionId;
  const read = db => db.read(reader => readAdmissionIntake(reader, id));
  assert.deepEqual(await read(copy), await read(store));
  assert.deepEqual((await service(copy).exportArchive(actor, grant)).archive, archive);
  for (const { payload } of projection.sealed) {
    for (const secret of ["private-detail", "private-set", payload.findingId, payload.revisionId]) {
      assert.ok(!JSON.stringify(archive).includes(secret));
    }
  }
});

test("linked supersession retains the old decision, rejects a fork or a missing prior", async t => {
  const groups = batches();
  groups.pop();
  const prior = { decisionId: id("admission-decision", 1), decisionRevisionId: rev(10),
    relation: "supersedes", reason: "New evidence.", reassessment: {
      reassessmentId: reassessment().reassessmentId, reassessmentRevisionId: rev(40),
    } };
  const replacement = { outcome: "declined", considered: ["core"], reconsideration: "permitted" };
  const next = decision({ outcome: "superseded", replacement }, {
    decisionId: id("admission-decision", 2), revisionId: rev(11), prior,
  });
  groups.push(["curator-1", [next]]);
  const store = createMemoryStore();
  t.after(() => store.close());
  await restoreArchive(store, pack(groups));
  await store.read(async r => {
    assert.equal((await r.revision(rev(10))).record.disposition.outcome, "both");
    assert.deepEqual((await r.revision(rev(11))).record.prior, prior);
  });
  const third = { decisionId: id("admission-decision", 3), revisionId: rev(12) };
  for (const bad of [decision(replacement, third), { ...next, ...third }]) {
    assert.throws(() => readArchive(pack([...groups, ["curator-1", [bad]]])), { code: "archive-invalid" });
  }
});
