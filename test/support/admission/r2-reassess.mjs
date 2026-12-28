import assert from "node:assert/strict";
import { test } from "node:test";
import { admissionHistory } from "../../../dist/persistence/admission-archive.js";
import { createAdmissionCuration } from "../../../dist/persistence/admission-curation.js";
import { createAdmissionOperations } from "../../../dist/persistence/admission-operations.js";
import { createAuthorizer } from "../../../dist/persistence/authz.js";
import { createArchiveService, restoreArchive } from "../../../dist/persistence/export.js";
import { canonicalDigest } from "../../../dist/persistence/jcs.js";
import { AT, candidate, collections, decisionSet, id, openMemory, policy, reassessment, rev } from "./fixtures.mjs";

const pin = record => ({ reassessmentId: record.reassessmentId, reassessmentRevisionId: record.revisionId });

function citing(record, reassessmentPin) {
  return { ...record, prior: { ...record.prior, reassessment: reassessmentPin } };
}

async function setup(store) {
  const { core, authorizer } = collections();
  const options = { store, authorizer, clock: () => AT };
  const curation = createAdmissionCuration(options);
  const ops = createAdmissionOperations(options);
  const subjects = new Set();

  async function snapshot() {
    return store.read(async reader => {
      const counts = await reader.counts();
      return {
        counts,
        revisions: await reader.listRevisions(0, counts.revisions + 1),
        events: await reader.listEvents(0, counts.events + 1),
        operations: await reader.listOperations(0, counts.operations + 1),
        heads: await Promise.all([...subjects].map(subject => reader.head(subject))),
      };
    });
  }

  async function commit(method, handle, record, subject) {
    const operationRef = "commit:" + record.revisionId;
    const result = await method(handle.actor, handle.grant, { operationRef, record });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.deepEqual(result.receipt.revisions.map(row => row.revisionId), [record.revisionId]);
    subjects.add(subject);
    await store.read(async reader => {
      assert.deepEqual((await reader.revision(record.revisionId)).record, record);
      assert.equal((await reader.head(subject)).revisionId, record.revisionId);
    });
    return record;
  }

  async function refuse(record, code, label, method = ops.decide, handle = core.decide) {
    const operationRef = "refused:" + label;
    const before = await snapshot();
    const result = await method(handle.actor, handle.grant, { operationRef, record });
    assert.equal(result.error?.code, code, label + ": " + JSON.stringify(result));
    assert.deepEqual(await snapshot(), before);
    await store.read(async reader => {
      assert.equal(await reader.operation(operationRef), null);
      assert.equal(await reader.revision(record.revisionId), null);
      assert.equal(await reader.head(record.decisionId), null);
    });
  }

  async function exportContents() {
    const actor = { id: "exporter" };
    const grant = { id: "export", actorId: actor.id, recordTypes: "*", actions: ["archive.export"] };
    const service = createArchiveService({ ...options, authorizer: createAuthorizer([grant]) });
    const result = await service.exportArchive(actor, grant);
    assert.equal(result.status, "succeeded", JSON.stringify(result.error));
    return result.archive;
  }

  const published = policy();
  await commit(curation.publishPolicy, core.decide, published, published.policyId);
  return {
    core, ops, published, refuse, exportContents,
    submit: record => commit(curation.submit, core.submit, record, record.candidateId),
    decide: record => commit(ops.decide, core.decide, record, record.decisionId),
    reassess: record => commit(curation.reassess, core.submit, record, record.reassessmentId),
  };
}

/** Open a reassessment for the first decline before the second takes its place. */
async function history(s) {
  const context = { policy: s.published, candidate: candidate({ withoutIntake: true }) };
  await s.submit(context.candidate);
  const first = await s.decide(decisionSet("declined", context).decision);
  const old = await s.reassess(reassessment({ ...context, decision: first }));
  const second = await s.decide(decisionSet("declined", { ...context, serial: 2, prior: first }).decision);
  return { context, old, second };
}

// The archive verifier must refuse the sequence the earlier writer accepted.
function checkForged(contents, accepted, stale) {
  const { revisions, operations } = structuredClone(contents);
  const row = revisions.find(r => r.revisionId === accepted.revisionId);
  row.record = citing(accepted, stale);
  row.sha256 = canonicalDigest(row.record);
  const verify = admissionHistory(revisions);
  for (const op of operations) {
    const batch = revisions.filter(r => r.operationRef === op.operationRef);
    if (op.operationRef === row.operationRef) {
      assert.throws(() => verify(op, batch), { code: "archive-invalid" });
      return;
    }
    verify(op, batch);
  }
  assert.fail("Missing decision operation");
}

/** Register the L2 regressions against any isolated store factory. */
export function register(open, label = open.name) {
  test(label + " L2 a reassessment of an earlier decision is refused and the ledger still exports", async t => {
    const store = await open(t);
    const s = await setup(store);
    const { context, old, second } = await history(s);
    await s.exportContents();
    const third = decisionSet("declined", { ...context, serial: 3, prior: second }).decision;
    await s.refuse(citing(third, pin(old)), "stale-revision", "stale-reassessment");
    await s.exportContents();

    const replacement = decisionSet("superseded",
      { ...context, serial: 4, prior: second, replacement: "registry" }).decision;
    await s.refuse(citing(replacement, pin(old)), "stale-revision", "stale-supersession");
    const withdrawal = decisionSet("withdrawn", { ...context, serial: 5, prior: second }).decision;
    await s.refuse(citing(withdrawal, pin(old)), "stale-revision", "stale-withdrawal", s.ops.withdraw, s.core.submit);
    await s.exportContents();

    // The refusal consumes nothing: the same decision without the stale pin is accepted.
    await s.decide(third);
    await s.exportContents();
  });

  test(label + " L2 a reassessment of the current prior is accepted, exported and restored", async t => {
    const store = await open(t);
    const s = await setup(store);
    const { context, old, second } = await history(s);
    const request = await s.reassess(reassessment({ ...context, serial: 2, decision: second }));
    const third = citing(decisionSet("declined", { ...context, serial: 3, prior: second }).decision, pin(request));
    // Even with a current request on file, the decision must cite that exact request.
    await s.refuse(citing(third, pin(old)), "stale-revision", "stale-with-current-request");
    await s.exportContents();
    await s.decide(third);
    const archive = await s.exportContents();
    const copy = openMemory(t);
    const contents = await restoreArchive(copy, archive);
    await copy.read(async reader => {
      assert.deepEqual((await reader.revision(third.revisionId)).record, third);
      assert.deepEqual((await reader.revision(request.revisionId)).record, request);
    });
    checkForged(contents, third, pin(old));
  });

  test(label + " L2 a missing, mismatched or foreign reassessment is refused", async t => {
    const store = await open(t);
    const s = await setup(store);
    const { context, old, second } = await history(s);
    const request = await s.reassess(reassessment({ ...context, serial: 2, decision: second }));
    const other = { policy: s.published, candidate: candidate({ withoutIntake: true, serial: 6 }), serial: 6 };
    await s.submit(other.candidate);
    const declined = await s.decide(decisionSet("declined", other).decision);
    const foreign = await s.reassess(reassessment({ ...other, decision: declined }));
    const third = decisionSet("declined", { ...context, serial: 3, prior: second }).decision;
    for (const [name, cited] of [
      ["missing", { reassessmentId: id("admission-reassessment", 999), reassessmentRevisionId: rev(999) }],
      ["other-id", { ...pin(request), reassessmentId: old.reassessmentId }],
      ["other-type", { ...pin(request), reassessmentRevisionId: second.revisionId }],
      ["other-candidate", pin(foreign)],
    ]) await s.refuse(citing(third, cited), "invalid-record", name);
    await s.exportContents();
    await s.decide(citing(third, pin(request)));
    await s.exportContents();
  });
}
