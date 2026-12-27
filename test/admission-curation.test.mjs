import assert from "node:assert/strict";
import test from "node:test";
import { readAdmissionCurrent } from "../dist/admission/current.js";
import { createAdmissionCuration } from "../dist/persistence/admission-curation.js";
import { runAdmission } from "../dist/persistence/admission-ledger.js";
import { createAuthorizer } from "../dist/persistence/authz.js";
import {
  AT, assessment, candidate, collections, decisionSet, determination, openMemory, openPgliteStore,
  policy, publishIntake, reassessment, rev, review,
} from "./support/admission/fixtures.mjs";

function service(store, config = collections(), clock = () => AT) {
  const api = createAdmissionCuration({ store, authorizer: config.authorizer, clock });
  let ref = 0;
  const call = (name, { actor, grant }, record, operationRef = "curate-" + ++ref) =>
    api[name](actor, grant, { operationRef, record });
  return { ...config, call, api };
}

function success(result) {
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  return result.receipt;
}

async function refused(pending, code = "denied") {
  const result = await pending;
  assert.equal(result.error?.code, code, JSON.stringify(result));
  return result;
}

const noFiles = { withoutIntake: true };
const pin = access => ({ determinationId: access.determinationId, determinationRevisionId: access.revisionId });

// Seed only the already-decided prerequisite. Reassessment itself must use
// the public handler, including all of its current-state and grant checks.
async function seedDecision(store, { authorizer, core }, records) {
  success(await runAdmission({
    store, authorizer, clock: () => AT, actor: core.decide.actor, capability: core.decide.grant,
    action: "admission.decide", collectionId: core.collectionId, operationRef: "seed-" + records[0].revisionId,
    request: records, validateFresh: async (_tx, context) => ({ records: context.request }),
  }));
}

for (const [label, open] of [["memory", openMemory], ["PGlite", openPgliteStore]]) {
  test(label + " records a submission, advisory assessments and review without deciding", async t => {
    const store = await open(t);
    const { call, core } = service(store);
    const run = await publishIntake(store, { public: true });
    const c = candidate({ run });
    const published = policy();
    published.clauses[0].statement = "Compare contemporary accounts of the release.";
    success(await call("publishPolicy", core.decide, published));
    const first = success(await call("submit", core.submit, c, "submit"));
    assert.equal(first.actorId, core.submit.actor.id);
    assert.equal(first.capabilityId, core.submit.grant.id);
    const a = assessment();
    const [f] = run.findings.public;
    a.findings.push({ findingId: f.findingId, findingRevisionId: f.revisionId,
      concern: "security", treatment: "Referred for review." });
    success(await call("assess", core.decide, a));
    success(await call("assess", core.decide, assessment({ serial: 2, candidate: c, policy: published },
      { evaluation: { kind: "portfolio", contribution: "Represents the first release." } })));
    const r = review();
    r.recusals.push({ actorId: "reviewer", conflict: "Contributor.", scope: "Whole review.",
      replacement: { kind: "designated", actorId: core.curator, process: "Charter section 1." } });
    success(await call("review", core.decide, r));
    const state = await store.read(reader => readAdmissionCurrent(reader, AT));
    assert.equal(state.latestDecision(core.collectionId, c.candidateId), null);
    assert.equal(state.latestAccess(core.collectionId, determination({ run }).scope), null);
    assert.equal(state.candidateHead(core.collectionId, c.candidateId).revisionId, c.revisionId);
    assert.equal((await run.read()).entries.length, run.facts.entries.length);
  });

  test(label + " checks exact D-08 predecessors across all four results and immutable retries", async t => {
    const store = await open(t);
    const { core, other, call } = service(store);
    const run = await publishIntake(store);
    const allowed = determination({ run });
    const receipt = success(await call("determine", core.determine, allowed, "initial"));
    const restricted = determination({ previous: allowed, serial: 2, result: "restricted" });
    restricted.scope.description = "Same files, reordered.";
    restricted.scope.manifests.reverse();
    restricted.scope.manifests[0].entryKeys.reverse();
    success(await call("determine", core.determine, restricted));
    const denied = determination({ previous: restricted, serial: 3, result: "denied" });
    success(await call("determine", core.determine, denied));
    const unknown = determination({ previous: denied, serial: 4, result: "unknown" });
    const stale = determination({ previous: allowed, serial: 4 });
    await refused(call("determine", core.determine, stale), "stale-revision");
    delete stale.previousDetermination;
    await refused(call("determine", core.determine, stale), "stale-revision");
    const subset = determination({ previous: denied, serial: 5 });
    subset.scope.manifests.pop();
    await refused(call("determine", core.determine, subset), "stale-revision");
    const replay = await call("determine", core.determine, allowed, "initial");
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.receipt, receipt);
    await refused(call("determine", core.determine, unknown, "initial"), "operation-ref-reused");
    success(await call("determine", core.determine, unknown));
    const independent = determination({ run, collection: other });
    success(await call("determine", other.determine, independent));
    const state = await store.read(reader => readAdmissionCurrent(reader, AT));
    assert.equal(state.latestAccess(core.collectionId, allowed.scope).result, "unknown");
    assert.equal(state.latestAccess(other.collectionId, allowed.scope).result, "allowed");
  });
}

test("all methods bind actor, capability, collection and record type", async t => {
  const store = openMemory(t);
  const { call, core, other, api } = service(store);
  const c = candidate(noFiles);
  const by = { ...c.submittedBy, capabilityId: "unissued" };
  await refused(call("submit", core.submit, { ...c, submittedBy: by }));
  await refused(call("submit", core.submit, { ...c, submittedBy: { ...c.submittedBy, actorId: "someone" } }));
  await refused(call("submit", core.decide, c));
  await refused(call("submit", other.submit, c));
  await refused(call("submit", { ...core.submit, grant: { ...core.submit.grant } }, c));
  await refused(call("submit", { ...core.submit, actor: core.decide.actor }, c));
  await refused(call("publishPolicy", core.determine, policy()));
  await refused(call("publishPolicy", other.decide, policy()));
  await refused(call("assess", core.submit, assessment()));
  await refused(call("review", core.determine, review()));
  await refused(call("determine", core.decide, determination()));
  await refused(call("reassess", core.determine, reassessment()));
  await refused(call("determine", core.determine, { ...determination(),
    authority: { ...determination().authority, capabilityId: core.decide.grant.id } }));
  for (const [name, record, field] of [
    ["publishPolicy", policy(), "publishedBy"], ["assess", assessment(), "assessedBy"], ["review", review(), "recordedBy"],
  ]) {
    record[field].actorId = other.curator;
    await refused(call(name, core.decide, record));
  }
  await refused(call("review", core.decide, policy()), "invalid-record");
  await refused(call("publishPolicy", core.decide, decisionSet("registry").decision), "invalid-record");
  await refused(api.submit(core.submit.actor, core.submit.grant, null), "invalid-request");
  assert.equal((await store.read(r => r.counts())).revisions, 0);
});

test("Core rejects unappointed curators and ungranted replacements", async t => {
  const store = openMemory(t);
  const config = collections();
  const { core, grants, admission } = config;
  const impostor = handle => ({ actor: { id: "guest" },
    grant: { ...handle.grant, actorId: "guest", id: "guest-" + handle.grant.id } });
  const judge = impostor(core.decide);
  const access = impostor(core.determine);
  config.authorizer = createAuthorizer([...grants, judge.grant, access.grant], admission);
  const { call } = service(store, config);
  await refused(call("publishPolicy", judge, policy({}, { publishedBy: { actorId: "guest", basis: "Claim." } })));
  const d = determination();
  d.authority.actorId = access.actor.id;
  d.authority.capabilityId = access.grant.id;
  await refused(call("determine", access, d));
  success(await call("publishPolicy", core.decide, policy()));
  success(await call("submit", core.submit, candidate(noFiles)));
  const r = review({}, { assessments: [], recusals: [{ actorId: "prior", scope: "Release", conflict: "Author",
    replacement: { kind: "designated", actorId: "guest", process: "Informal nomination" } }] });
  await refused(call("review", core.decide, r));
  r.reviewers = [{ actorId: "guest" }];
  r.recusals[0].actorId = core.curator;
  await refused(call("review", core.decide, r));
});

test("candidate revision requires original submitter and latest head, retries retain original receipt", async t => {
  const store = openMemory(t);
  const config = collections();
  const { core, grants, admission } = config;
  const second = { actor: { id: "another" }, grant: { ...core.submit.grant, actorId: "another", id: "another-submit" } };
  config.authorizer = createAuthorizer([...grants, second.grant], admission);
  const { call } = service(store, config);
  const c = candidate(noFiles);
  const first = success(await call("submit", core.submit, c, "first"));
  const edited = { ...c, revisionId: rev(50), previousRevisionId: c.revisionId, revisionReason: "New source." };
  await refused(call("submit", second, { ...edited, submittedBy: { ...c.submittedBy,
    actorId: second.actor.id, capabilityId: second.grant.id } }));
  success(await call("submit", core.submit, edited));
  await refused(call("submit", core.submit, { ...edited, revisionId: rev(51) }), "stale-revision");
  assert.deepEqual(success(await call("submit", core.submit, c, "first")), first);
  success(await call("publishPolicy", core.decide, policy()));
  await refused(call("assess", core.decide, assessment()), "stale-revision");
  await refused(call("review", core.decide, review()), "stale-revision");
  success(await call("assess", core.decide, assessment({ candidate: edited })));
});

test("advice uses current effective policy, clause kinds and same-collection pins", async t => {
  const store = openMemory(t);
  let now = AT;
  const { call, core, other } = service(store, collections(), () => now);
  const c = candidate(noFiles);
  const p = policy();
  const next = policy({}, { previousRevisionId: p.revisionId, revisionReason: "New criteria.",
    revisionId: rev(70), policyVersion: "2026.2", effectiveFrom: "2026-03-02T00:00:00.000Z" });
  success(await call("submit", core.submit, c));
  success(await call("publishPolicy", core.decide, p));
  success(await call("publishPolicy", core.decide, next));
  await refused(call("publishPolicy", core.decide, { ...next, revisionId: rev(71) }), "stale-revision");
  const a = assessment({ policy: next });
  await refused(call("assess", core.decide, a), "stale-revision");
  success(await call("assess", core.decide, assessment()));
  now = next.effectiveFrom;
  await refused(call("review", core.decide, review()), "stale-revision");
  await refused(call("review", core.decide, review({ policy: next })), "stale-revision");
  const wrongKind = assessment({ policy: next });
  wrongKind.policy.clauseKeys = ["partial"];
  wrongKind.evaluation.criteria[0].clauseKey = "partial";
  await refused(call("assess", core.decide, wrongKind), "invalid-record");
  success(await call("publishPolicy", other.decide, policy({ collection: other })));
  await refused(call("assess", other.decide, assessment({ collection: other, candidate: c })), "stale-revision");
});

test("D-08 requires an explicit basis and an exact verified multipart scope", async t => {
  const store = openMemory(t);
  const { call, core } = service(store);
  const run = await publishIntake(store);
  const scope = {
    kind: "complete-intake", description: "All parts.", intake: run.intake,
    manifest: run.disposition.manifest, partsDigest: run.disposition.partsDigest,
    partCount: run.parts.length, entryCount: run.facts.entries.length,
  };
  const d = determination({ scope });
  for (const statement of ["", "https://example.org/license", "Publicly available."]) {
    await refused(call("determine", core.determine, { ...d, basis: { ...d.basis, statement } }), "invalid-record");
  }
  await refused(call("determine", core.determine, { ...d, basis: { ...d.basis, evidence: [] } }), "invalid-record");
  await refused(call("determine", core.determine, { ...d, scope: { ...scope, entryCount: scope.entryCount + 1 } }),
    "invalid-record");
  const invalid = determination({ run });
  invalid.scope.manifests[0].entryKeys.push("absent");
  await refused(call("determine", core.determine, invalid), "invalid-record");
  success(await call("determine", core.determine, d));
});

test("sealed and restricted Finding identities stay out of public text, pins and error details", async t => {
  const store = openMemory(t);
  const { call, core } = service(store);
  const run = await publishIntake(store, { sealed: true, restricted: true });
  const before = await store.read(reader => reader.counts());
  for (const f of [...run.findings.sealed, ...run.findings.restricted]) {
    const d = determination({ run });
    d.findings.push({ findingId: f.findingId, findingRevisionId: f.revisionId, concern: "security", treatment: "Seen." });
    for (const result of [
      await refused(call("determine", core.determine, d), "invalid-record"),
      await refused(call("publishPolicy", core.decide, policy({}, { title: "Contains " + f.findingId })), "invalid-record"),
      await refused(call("submit", core.submit, candidate({ run }, { openQuestions: [f.revisionId] })), "invalid-record"),
    ]) {
      assert(!JSON.stringify(result).includes(f.findingId));
      assert(!JSON.stringify(result).includes(f.revisionId));
    }
  }
  assert.deepEqual(await store.read(reader => reader.counts()), before);
  const c = candidate({ run });
  c.disclosure.classification = "restricted";
  await refused(call("submit", core.submit, c), "invalid-record");
  success(await call("submit", core.submit, candidate({ run })));
});

test("reassessment pins the latest decision, permits either named grant and leaves prior history intact", async t => {
  const store = openMemory(t);
  const config = service(store);
  const { call, core } = config;
  const first = decisionSet("declined", noFiles);
  success(await call("publishPolicy", core.decide, first.policy));
  success(await call("submit", core.submit, first.candidate));
  const request = reassessment({ decision: first.decision });
  await refused(call("reassess", core.submit, request), "stale-revision");
  await seedDecision(store, config, first.records);
  await refused(call("reassess", core.decide, request));
  success(await call("reassess", core.submit, request, "reopen"));
  const next = decisionSet("deferred", { serial: 2, candidate: first.candidate, policy: first.policy, prior: first.decision });
  await seedDecision(store, config, next.records);
  await refused(call("reassess", core.submit, request), "stale-revision");
  assert.equal((await call("reassess", core.submit, request, "reopen")).replayed, true);
  const second = reassessment({ decision: next.decision, serial: 2 }, { requestedBy: next.decision.authority });
  success(await call("reassess", core.decide, second));
  const state = await store.read(reader => readAdmissionCurrent(reader, AT));
  assert.equal(state.latestDecision(core.collectionId, first.candidate.candidateId).revisionId, next.decision.revisionId);
});

test("access-change reassessment requires current access for the prior Core scope", async t => {
  const store = openMemory(t);
  const config = service(store);
  const { call, core } = config;
  const run = await publishIntake(store);
  const set = decisionSet("core", { run });
  success(await call("publishPolicy", core.decide, set.policy));
  success(await call("submit", core.submit, set.candidate));
  success(await call("determine", core.determine, set.determination));
  await seedDecision(store, config, set.records);
  const restriction = determination({ serial: 2, previous: set.determination, result: "restricted" });
  const subset = determination({ run, partial: true, serial: 3, result: "denied" });
  success(await call("determine", core.determine, restriction));
  success(await call("determine", core.determine, subset));
  const request = access => reassessment({ decision: set.decision }, { trigger: "access-change", access: pin(access) });
  await refused(call("reassess", core.submit, request(set.determination)), "stale-revision");
  await refused(call("reassess", core.submit, request(subset)), "invalid-record");
  success(await call("reassess", core.submit, request(restriction)));
  const state = await store.read(reader => readAdmissionCurrent(reader, AT));
  const prior = state.latestDecision(core.collectionId, set.candidate.candidateId);
  assert.equal(prior.disposition.core.access.determinationRevisionId, set.determination.revisionId);
});

test("grant validity is rechecked inside the writer and a denial leaves the reference free", async t => {
  const store = openMemory(t);
  const config = collections();
  config.core.submit.grant.expiresAt = "2026-03-01T10:00:01.000Z";
  config.authorizer = createAuthorizer(config.grants, config.admission);
  let first = true;
  const { call, core } = service(store, config, () => {
    if (!first) return core.submit.grant.expiresAt;
    first = false;
    return AT;
  });
  const c = candidate(noFiles);
  await refused(call("submit", core.submit, c, "expires"));
  assert.equal((await store.read(r => r.counts())).operations, 0);
  success(await service(store, config).call("submit", core.submit, c, "expires"));
});

test("concurrent D-08 replacements cannot fork one scope", async t => {
  const store = openMemory(t);
  const { call, core } = service(store);
  const run = await publishIntake(store);
  const previous = determination({ run });
  success(await call("determine", core.determine, previous));
  const contenders = ["restricted", "denied"].map((result, index) =>
    determination({ serial: index + 2, previous, result }));
  const attempts = await Promise.all(contenders.map(d => call("determine", core.determine, d)));
  assert.deepEqual(attempts.map(a => a.status).sort(), ["conflict", "succeeded"]);
  const winner = attempts.findIndex(a => a.status === "succeeded");
  assert.equal(attempts[1 - winner].error.code, "stale-revision");
  const state = await store.read(r => readAdmissionCurrent(r, AT));
  assert.equal(state.latestAccess(core.collectionId, previous.scope).revisionId, contenders[winner].revisionId);
});
