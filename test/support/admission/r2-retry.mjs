import assert from "node:assert/strict";
import { test } from "node:test";
import { createAdmissionCuration } from "../../../dist/persistence/admission-curation.js";
import { createAdmissionOperations } from "../../../dist/persistence/admission-operations.js";
import { createAuthorizer } from "../../../dist/persistence/authz.js";
import { createArchiveService } from "../../../dist/persistence/export.js";
import { intakeClaim } from "../../../dist/persistence/intake-state.js";
import { AT, candidate, collections, decisionSet, determination, policy, publishIntake, rev } from "./fixtures.mjs";

function succeeded(result) {
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  return result;
}

function conflict(result) {
  assert.equal(result.status, "conflict", JSON.stringify(result));
  assert.equal(result.error.code, "operation-ref-reused");
}

async function setup(t, open, sealedGaps) {
  const original = await open(t);
  const { core, grants, admission } = collections();
  const actor = { id: "archivist" };
  const grant = { id: "archive", actorId: actor.id, recordTypes: "*", actions: ["archive.export", "archive.import"] };
  const alternate = { ...core.decide.grant, id: "alternate-grant" };
  const authorizer = createAuthorizer([...grants, grant, alternate], admission);
  const options = store => ({ store, authorizer, clock: () => AT });
  const api = store => ({ ...createAdmissionCuration(options(store)), ...createAdmissionOperations(options(store)) });
  const source = api(original);
  const run = await publishIntake(original, { sealedGaps });
  const published = policy();
  const submitted = candidate({ run });
  const access = determination({ run });
  const { decision } = decisionSet("core", { run, policy: published, candidate: submitted, determination: access });
  const entries = [];
  async function commit(method, handle, record, extra = {}) {
    const request = { operationRef: "retry-" + method, record, ...extra };
    const call = (service, changes = {}, capability = handle.grant) =>
      service[method](handle.actor, capability, structuredClone({ ...request, ...changes }));
    const first = succeeded(await call(source));
    assert.equal(first.replayed, false);
    const replay = { ...first, replayed: true };
    assert.deepEqual(await call(source), replay);
    entries.push({ call, request, replay });
  }
  await commit("publishPolicy", core.decide, published);
  await commit("submit", core.submit, submitted);
  await commit("determine", core.determine, access);
  const coverage = (await run.readWithheld()).filter(f => f.concern === "incomplete-coverage")
    .map(({ findingId, findingRevisionId }) => ({
      findingId, findingRevisionId, clauseKey: "limited", coverage: "incomplete", statement: "Private exception.",
    }));
  assert.equal(coverage.length, sealedGaps);
  await commit("decide", core.decide, decision, sealedGaps ? { privateIncompleteCoverage: coverage } : {});
  assert.equal(entries.at(-1).replay.receipt.revisions.length, 2);

  const { archive } = succeeded(await createArchiveService(options(original)).exportArchive(actor, grant));
  const restored = await open(t);
  const { counts } = succeeded(await createArchiveService(options(restored)).importArchive(actor, grant, archive));
  async function unchanged() {
    await restored.read(async reader => {
      assert.deepEqual(await reader.counts(), { ...counts });
      for (const { request } of entries) assert.equal(await intakeClaim(reader, request.operationRef), null);
    });
  }
  await unchanged();
  return { entries, source, target: api(restored), alternate, unchanged };
}

export function register(open, label = open.name) {
  test(label + " restored public admission retries return the complete original receipts", async t => {
    const { entries, target, alternate, unchanged } = await setup(t, open, 0);
    for (const { call, request, replay } of entries) {
      assert.deepEqual(await call(target), replay, request.operationRef);
      conflict(await call(target, { record: { ...request.record, revisionId: rev(999) } }));
    }
    const [publication] = entries;
    conflict(await publication.call(target, {}, alternate));
    conflict(await publication.call(target, { record: { ...publication.request.record, title: "Changed policy" } }));
    const decision = entries.at(-1);
    conflict(await publication.call({ ...target, publishPolicy: target.review }));
    assert.deepEqual(await decision.call(target, { privateIncompleteCoverage: [] }), decision.replay);
    conflict(await decision.call(target, { extra: true }));
    assert.deepEqual(await decision.call(target), decision.replay);
    await unchanged();
  });

  test(label + " restored admission cannot verify private coverage", async t => {
    const { entries, source, target, unchanged } = await setup(t, open, 1);
    const { call, request } = entries.at(-1);
    const changed = [{ ...request.privateIncompleteCoverage[0], statement: "Changed private exception." }];
    conflict(await call(source, { privateIncompleteCoverage: changed }));
    for (const privateIncompleteCoverage of [request.privateIncompleteCoverage, changed]) {
      const result = await call(target, { privateIncompleteCoverage });
      assert.equal(result.status, "partial", JSON.stringify(result));
      assert.equal(result.error.code, "incomplete");
      assert.ok(!JSON.stringify(result).includes(privateIncompleteCoverage[0].statement));
    }
    conflict(await call(target, { record: { ...request.record, rationale: "Changed public rationale." } }));
    await unchanged();
  });
}
