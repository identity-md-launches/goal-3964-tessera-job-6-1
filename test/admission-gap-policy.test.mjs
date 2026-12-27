import assert from "node:assert/strict";
import test from "node:test";
import * as publicApi from "../dist/persistence/index.js";
import { checkAdmissionDecision } from "../dist/admission/gates.js";
import { readAdmissionIntake } from "../dist/admission/intake.js";
import { canonicalIntakeRequest, intakeRequestDigest } from "../dist/intake/identity.js";
import { projectIntake } from "../dist/intake/projection.js";
import { createIntakePublication } from "../dist/intake/publication.js";
import { createIntakeRelease } from "../dist/intake/release.js";
import {
  inspectPrivateAdmissionFindings, inspectPrivateAdmissionCoverage, privateAdmissionEvidence,
  recordPrivateAdmissionEvidence, checkPrivateAdmissionReplay,
} from "../dist/persistence/admission-private.js";
import { appendAdmissionRecords } from "../dist/persistence/admission-store.js";
import { createArchiveService } from "../dist/persistence/export.js";
import { claimIntake } from "../dist/persistence/intake-state.js";
import { canonicalDigest } from "../dist/persistence/jcs.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { openPostgresStore } from "../dist/persistence/postgres/index.js";
import { openPglite } from "./support/persistence/pglite.mjs";

const id = (kind, n) => `urn:tessera:${kind}:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rev = (n) => id("revision", n);
const AT = "2026-03-01T10:00:00.000Z";
const DUE = "2026-03-06T00:00:00.000Z";
const CANARY = "PrivateCanary7f3a";
const COLLECTION = id("collection", 1);
const PUBLIC = { classification: "public" };
const authority = (action, actorId) => ({ actorId, capabilityId: "cap-1", action, basis: "Charter, section 2." });
const candidatePin = { candidateId: id("archive-candidate", 1), candidateRevisionId: rev(1) };
const base = { schemaVersion: "1", collectionId: COLLECTION, disclosure: PUBLIC };
const policy = {
  schemaVersion: "1", collectionId: COLLECTION, recordType: "admission-policy", policyId: id("admission-policy", 1), revisionId: rev(3), policyVersion: "2026.1",
  title: "Core admission policy", archiveClasses: ["core"],
  clauses: [
    { clauseKey: "core.significance", kind: "criterion", statement: "Documents a stage of model evolution." },
    { clauseKey: "permit", kind: "permits-incomplete-coverage", statement: "Document each limitation." },
  ],
  publishedBy: { actorId: "governance-1", basis: "Charter, section 1." }, effectiveFrom: AT,
};
const candidate = (intake) => ({
  ...base, recordType: "archive-candidate", candidateId: candidatePin.candidateId, revisionId: rev(1), proposedClasses: ["core"],
  subject: { kind: "unresolved", description: "Upload of unknown lineage." }, proposedScope: "All uploaded files.",
  submittedBy: authority("admission.submit", "submitter-1"), evidence: [], openQuestions: ["Who published it?"], submittedAt: AT,
  ...(intake ? { intake } : {}),
});
const actor = { id: "inspector" };
const grant = { id: "inspect", actorId: actor.id, recordTypes: "*", actions: ["intake.run", "intake.release", "archive.export", "archive.import"] };
const authorizer = publicApi.createAuthorizer([grant]);
const operationRef = "inspect-upload";
const exception = ({ findingId, findingRevisionId }, statement = CANARY) => ({
  findingId, findingRevisionId, clauseKey: "permit", coverage: "incomplete", statement,
});

async function publish(store, mixed, alter) {
  const request = { path: "inputs", scannerVersion: "scanner-1", policyDigest: canonicalDigest("policy"),
    embargo: { sealId: "set", releaseAt: DUE } };
  const identity = { actorId: actor.id, capabilityId: grant.id };
  const requestDigest = intakeRequestDigest(canonicalIntakeRequest("intake.run", identity, request));
  const owner = "worker";
  const { lease } = await store.transact(async tx => {
    await claimIntake(tx, { operationRef, requestDigest, at: AT });
    return claimIntake.lease.acquire(tx, { operationRef, requestDigest, at: AT, owner });
  });
  const files = [1, 2, 3].map(n => ({
    path: n + ".pkl", size: n, sha256: canonicalDigest(n), incomplete: true,
    findings: n === 1 ? [] : [{ kind: "pickle-import", detail: n === 2 ? "Review" : CANARY }],
  }));
  const projection = projectIntake({ ...request, operationRef, timestamp: AT, outcome: "observed", files, embargoUntil: DUE });
  // First summary and second file's observation are public. The second
  // summary and both Findings on the third file are still under embargo.
  if (mixed) projection.publicRecords.push(...projection.sealed.splice(0, 2).map(s => s.payload));
  alter?.(projection.sealed);
  const result = await createIntakePublication({ store, authorizer, clock: () => AT })
    .publish(actor, grant, { ...request, operationRef, projection, owner, fence: lease.fence });
  assert.equal(result.status, "succeeded");
  return projection.publicRecords[2].revisionId;
}

async function inputFor(tx, intakeRevisionId) {
  const intake = await readAdmissionIntake(tx, intakeRevisionId);
  const privateFacts = await inspectPrivateAdmissionCoverage(tx, intake.operationRef, intake.manifests);
  const pin = { intakeId: intake.intakeId, intakeRevisionId };
  const { manifestId, manifestRevisionId } = intake.manifests[0];
  const scope = { kind: "entries", description: "All files.",
    manifests: [{ manifestId, manifestRevisionId, entryKeys: intake.entries.map(e => e.entryKey) }] };
  const evidence = [{ kind: "evidence", evidenceId: id("evidence", 1) }];
  const access = {
    schemaVersion: "1", collectionId: COLLECTION, recordType: "access-determination",
    determinationId: id("access-determination", 1), revisionId: rev(4), action: "public-download", scope, result: "allowed",
    basis: { grounds: ["rights"], statement: "Written grant.", evidence }, authority: authority("access.determine", "access-1"),
    conditions: [], findings: [], uncertainty: [], notDetermined: ["redistribution", "mirroring", "modification", "execution"],
    determinedAt: AT, disclosure: PUBLIC,
  };
  const findings = intake.findings.map(f => ({
    findingId: f.findingId, findingRevisionId: f.revisionId, treatment: "Reviewed.",
    concern: f.kind === "observation" ? "security" : f.kind,
  }));
  const incompleteCoverage = findings.filter(f => f.concern === "incomplete-coverage").map(f => exception(f, "File unscanned."));
  const core = {
    archiveRecord: { archiveRecordId: id("archive-record", 1), archiveRecordRevisionId: rev(5) },
    intake: pin, scope, access: { determinationId: access.determinationId, determinationRevisionId: rev(4), result: "allowed" },
    publicDownload: { action: "public-download", trigger: "core-admission", appliesTo: "admitted-scope-only", furtherApproval: "none" },
    incompleteCoverage,
  };
  const decision = {
    ...base, recordType: "admission-decision", decisionId: id("admission-decision", 1), revisionId: rev(10), candidate: candidatePin,
    disposition: { outcome: "core", core }, scope: "The release as uploaded.", authority: authority("admission.decide", "curator-1"),
    policy: { policyId: policy.policyId, policyRevisionId: policy.revisionId, policyVersion: policy.policyVersion,
      clauseKeys: incompleteCoverage.length ? ["core.significance", "permit"] : ["core.significance"] },
    rationale: "Significant release.", evidence, findings, uncertainty: [],
    conflicts: [], assessments: [], reviews: [], recusals: [], conditions: [], decidedAt: AT,
  };
  return { decision, policy, candidate: candidate(pin), access, intake, privateFacts,
    privateIncompleteCoverage: privateFacts.sealedGaps.map(f => exception(f)) };
}

function records({ candidate, decision, access }) {
  const { archiveRecord, ...details } = decision.disposition.core;
  return [policy, candidate, access, decision, {
    ...base, recordType: "core-archive-record", archiveRecordId: archiveRecord.archiveRecordId,
    revisionId: archiveRecord.archiveRecordRevisionId, archiveClass: "core",
    decision: { decisionId: decision.decisionId, decisionRevisionId: decision.revisionId, outcome: "core" },
    candidate: candidatePin, policy: decision.policy, subject: candidate.subject,
    ...details, coverage: { kind: "stated-scope" }, links: [],
    doesNotImply: ["rights", "authenticity", "integrity", "safety", "preservation", "retrievability"], createdAt: AT,
  }];
}

for (const mixed of [false, true]) test(mixed ? "mixed gaps require separate exceptions" : "sealed-only gaps stay private", async t => {
  const store = createMemoryStore();
  t.after(() => store.close());
  const revision = await publish(store, mixed);
  await store.transact(async tx => {
    const input = await inputFor(tx, revision);
    const { privateFacts, privateIncompleteCoverage: items, decision, intake } = input;
    assert.equal(privateFacts.evidenceStatus, "verified");
    assert.equal(items.length, mixed ? 2 : 3);
    assert.equal(privateFacts.withheldSecurityFindingIds.length, mixed ? 1 : 2);
    assert.deepEqual(checkAdmissionDecision(input), { ok: true });
    assert.equal(checkAdmissionDecision({ ...input, privateFacts: { ...privateFacts, intakeOperationRef: "other" } }).ok, false);
    const legacy = await inspectPrivateAdmissionFindings(tx, operationRef, intake.manifests);
    assert.equal(checkAdmissionDecision({ ...input, privateFacts: legacy, privateIncompleteCoverage: [] }).ok, false);
    const [first, ...rest] = items;
    const expected = checkAdmissionDecision({ ...input, privateIncompleteCoverage: [] });
    assert.equal(expected.ok, false);
    assert.equal(expected.refusals.length, 1);
    assert.equal(expected.refusals[0].code, "incomplete-coverage");
    for (const invalid of [
      undefined, null, rest, [...items, first], [rest[0], ...rest],
      ...[{ findingId: id("finding", 99) }, { findingRevisionId: rev(99) }, { coverage: "complete" },
        { statement: "  " }, { clauseKey: "core.significance" }, { clauseKey: CANARY }, { extra: true }]
        .map(change => [{ ...first, ...change }, ...rest]),
    ]) assert.deepEqual(checkAdmissionDecision({ ...input, privateIncompleteCoverage: invalid }), expected);
    const text = JSON.stringify([records(input), expected]);
    for (const f of [...privateFacts.sealedGaps, ...privateFacts.sealedObservations]) {
      for (const value of [CANARY, f.findingId, f.findingRevisionId]) {
        assert.ok(!text.includes(value));
      }
      assert.equal(checkAdmissionDecision({ ...input, decision: { ...decision, rationale: f.findingRevisionId } }).ok, false);
    }
    if (mixed) {
      const gap = decision.disposition.core.incompleteCoverage[0];
      assert.deepEqual(checkAdmissionDecision({ ...input, privateIncompleteCoverage: [gap, ...rest] }), expected);
      const without = concern => ({ ...decision, findings: decision.findings.filter(f => f.concern !== concern) });
      assert.equal(checkAdmissionDecision({ ...input, decision: without("security") }).refusals[0].code, "finding-citation");
      const deferred = { ...decision, disposition: {
        outcome: "deferred", considered: ["core"], state: "open", openConditions: ["Review access."],
      } };
      const held = { ...input, decision: deferred, privateIncompleteCoverage: [] };
      assert.deepEqual(checkAdmissionDecision(held), { ok: true });
      assert.equal(checkAdmissionDecision({ ...held, decision: { ...deferred, findings: [] } }).refusals[0].code, "finding-citation");
      const noGap = structuredClone(without("incomplete-coverage"));
      noGap.disposition.core.incompleteCoverage = [];
      assert.equal(checkAdmissionDecision({ ...input, decision: noGap }).ok, false);
      const fake = structuredClone(decision);
      const observation = fake.findings.find(f => f.concern === "security");
      observation.concern = "incomplete-coverage";
      fake.disposition.core.incompleteCoverage.push(exception(observation, "Unjustified extra gap."));
      assert.equal(checkAdmissionDecision({ ...input, decision: fake }).ok, false);
    } else assert.deepEqual(decision.policy.clauseKeys, ["core.significance"]);
  });
});

/** One event per revision: the intake verifier relies on the two sequences staying aligned. */
const receipt = async (tx, rows) => {
  const { operations, events } = await tx.counts();
  const target = ({ recordType, subjectId, revisionId, previousRevisionId }) => ({ recordType, subjectId, revisionId, previousRevisionId });
  const by = { operationRef: rows[0].operationRef, actorId: "curator-1", capabilityId: "cap-1" };
  await tx.appendOperation({ ...by, sequence: operations + 1, type: "records.create", revisions: rows.map(target),
    events: { first: events + 1, last: events + rows.length }, committedAt: AT, requestDigest: canonicalDigest("request") });
  await tx.appendEvents(rows.map((row, i) => ({ ...by, sequence: events + 1 + i, type: "record.created", target: target(row),
    at: AT, outcome: "succeeded", evidenceRef: null })));
};

for (const [name, open] of [
  ["memory", createMemoryStore],
  ["PGlite", async () => openPostgresStore({ client: await openPglite(), ownsClient: true })],
]) test(name + " private evidence is atomic and replay compares the original input after release", async t => {
  const store = await open();
  t.after(() => store.close());
  const revision = await publish(store, true);
  const write = omit => store.transact(async tx => {
    const input = await inputFor(tx, revision);
    assert.deepEqual(checkAdmissionDecision(input), { ok: true });
    const rows = await appendAdmissionRecords(tx, "decision", records(input));
    const items = input.privateIncompleteCoverage;
    const recording = recordPrivateAdmissionEvidence(tx, rev(10), operationRef, input.intake.manifests,
      omit ? items.slice(1) : items);
    if (omit) await recording.catch(() => {});
    else await recording;
    await receipt(tx, rows);
    return items;
  });
  const before = await store.read(r => r.counts());
  await assert.rejects(write(true), { code: "invalid-request" });
  assert.deepEqual(await store.read(r => r.counts()), before);
  assert.equal(await store.transact(tx => privateAdmissionEvidence(tx, rev(10))), null);
  const items = await write(false);
  const saved = await store.transact(tx => privateAdmissionEvidence(tx, rev(10)));
  assert.deepEqual(saved.privateIncompleteCoverage, items);
  assert.equal(saved.findings.filter(f => f.concern === "security").length, 1);
  const visible = await store.read(async r => JSON.stringify([
    await r.listRevisions(0, 100), await r.listEvents(0, 100), await r.listOperations(0, 100),
  ]));
  for (const secret of [CANARY, ...saved.findings.flatMap(f => [f.findingId, f.findingRevisionId])]) {
    assert.ok(!visible.includes(secret));
  }
  const release = createIntakeRelease({ store, authorizer, clock: () => DUE });
  for (let i = 0; i < saved.findings.length; i++) {
    assert.equal((await release.release(actor, grant, { operationRef: "release-" + i })).status, "succeeded");
  }
  await store.transact(async tx => {
    const input = await inputFor(tx, revision);
    assert.deepEqual(input.privateFacts.sealedGaps, []);
    assert.deepEqual(checkAdmissionDecision(input), { ok: true });
    assert.equal(checkAdmissionDecision({ ...input, privateIncompleteCoverage: items }).ok, false);
    assert.deepEqual(await privateAdmissionEvidence(tx, rev(10)), saved);
    await checkPrivateAdmissionReplay(tx, rev(10), structuredClone(items));
  });
  for (const changed of [[], [{ ...items[0], statement: "changed" }, items[1]], items.toReversed()]) {
    await assert.rejects(store.transact(tx => checkPrivateAdmissionReplay(tx, rev(10), changed)),
      { code: "operation-ref-reused" });
  }
});

test("a restored intake without its local settlement cannot establish complete coverage", async t => {
  const source = createMemoryStore();
  const restored = createMemoryStore();
  t.after(() => source.close());
  t.after(() => restored.close());
  const revision = await publish(source, false);
  const archive = store => createArchiveService({ store, authorizer, clock: () => AT });
  const result = await archive(source).exportArchive(actor, grant);
  assert.equal(result.status, "succeeded");
  assert.ok(!JSON.stringify(result.archive).includes(CANARY));
  assert.equal((await archive(restored).importArchive(actor, grant, result.archive)).status, "succeeded");
  await restored.transact(async tx => {
    const input = await inputFor(tx, revision);
    assert.equal(input.privateFacts.evidenceStatus, "unknown");
    const legacy = await inspectPrivateAdmissionFindings(tx, operationRef, input.intake.manifests);
    for (const privateFacts of [input.privateFacts, legacy]) {
      assert.ok(checkAdmissionDecision({ ...input, privateFacts }).refusals.some(r => r.code === "gate-facts"));
    }
  });
});

test("a sealed summary must match the verified file within its manifest", async t => {
  const store = createMemoryStore();
  t.after(() => store.close());
  const revision = await publish(store, false, sealed => {
    const scope = sealed[0].payload.finding.scope;
    scope.coverage = scope.coverage.replace("entry file-1,", "entry file-2,");
  });
  await assert.rejects(store.transact(tx => inputFor(tx, revision)), { code: "integrity" });
});
