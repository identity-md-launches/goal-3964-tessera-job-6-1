import assert from "node:assert/strict";
import test from "node:test";
import { createAdmissionCuration } from "../dist/persistence/admission-curation.js";
import { createAdmissionOperations } from "../dist/persistence/admission-operations.js";
import {
  AT, candidate, collections, decisionSet, openMemory, openPgliteStore, policy, publishIntake,
} from "./support/admission/fixtures.mjs";

// Publish the policy and submit the candidate through the public curation handlers.
async function setup(store, { withRun = true } = {}) {
  const config = collections();
  const clock = () => AT;
  const curation = createAdmissionCuration({ store, authorizer: config.authorizer, clock });
  const ops = createAdmissionOperations({ store, authorizer: config.authorizer, clock });
  const run = withRun ? await publishIntake(store, { public: true }) : undefined;
  const published = policy();
  published.clauses[0].statement = "Compare contemporary accounts of the release.";
  const { core } = config;
  let receipt = await curation.publishPolicy(core.decide.actor, core.decide.grant,
    { operationRef: "policy-1", record: published });
  assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
  const c = candidate(run ? { run } : { withoutIntake: true });
  receipt = await curation.submit(core.submit.actor, core.submit.grant, { operationRef: "submit-1", record: c });
  assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
  return { ...config, ops, run, published, candidate: c };
}

for (const [label, open] of [["memory", openMemory], ["PGlite", openPgliteStore]]) {
  test(label + " records a declined decision once and replays the same request", async t => {
    const store = await open(t);
    const s = await setup(store);
    const { core, ops, published, candidate: c, run } = s;
    const record = decisionSet("declined", { run, policy: published, candidate: c }).decision;
    const first = await ops.decide(core.decide.actor, core.decide.grant, { operationRef: "decide-1", record });
    assert.equal(first.status, "succeeded", JSON.stringify(first));
    assert.equal(first.replayed, false);
    assert.equal(first.receipt.actorId, core.decide.actor.id);
    assert.equal(first.receipt.revisions.length, 1);

    const replay = await ops.decide(core.decide.actor, core.decide.grant, { operationRef: "decide-1", record });
    assert.equal(replay.status, "succeeded", JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.receipt, first.receipt);

    const changed = { ...record, rationale: "A different rationale." };
    const conflict = await ops.decide(core.decide.actor, core.decide.grant, { operationRef: "decide-1", record: changed });
    assert.equal(conflict.error?.code, "operation-ref-reused", JSON.stringify(conflict));
  });

  test(label + " refuses a decision without the decide grant and archive outcomes", async t => {
    const store = await open(t);
    const s = await setup(store);
    const { core, ops, published, candidate: c, run } = s;
    const record = decisionSet("declined", { run, policy: published, candidate: c }).decision;
    const denied = await ops.decide(core.submit.actor, core.submit.grant, { operationRef: "decide-denied", record });
    assert.equal(denied.error?.code, "denied", JSON.stringify(denied));

    // Archive effects are not constructed by this operation yet; the decision must not commit.
    const registry = decisionSet("registry", { policy: published, candidate: candidate({ withoutIntake: true }) }).decision;
    const refused = await ops.decide(core.decide.actor, core.decide.grant, { operationRef: "decide-registry", record: registry });
    assert.equal(refused.error?.code, "invalid-record", JSON.stringify(refused));
  });

  test(label + " lets only the submitter withdraw and reports status", async t => {
    const store = await open(t);
    const s = await setup(store, { withRun: false });
    const { core, ops, published, candidate: c } = s;
    const withdrawal = decisionSet("withdrawn", { policy: published, candidate: c }).decision;
    const wrong = await ops.withdraw(core.decide.actor, core.decide.grant, { operationRef: "withdraw-wrong", record: withdrawal });
    assert.equal(wrong.error?.code, "denied", JSON.stringify(wrong));

    const done = await ops.withdraw(core.submit.actor, core.submit.grant, { operationRef: "withdraw-1", record: withdrawal });
    assert.equal(done.status, "succeeded", JSON.stringify(done));
    const status = await ops.status("withdraw-1");
    assert.equal(status.status, "succeeded", JSON.stringify(status));
  });
}
