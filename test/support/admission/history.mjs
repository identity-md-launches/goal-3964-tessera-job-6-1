import assert from "node:assert/strict";
import { test } from "node:test";
import { getArchiveRecord, searchAdmission } from "../../../dist/admission/views.js";
import { createAdmissionCuration } from "../../../dist/persistence/admission-curation.js";
import { createAdmissionOperations } from "../../../dist/persistence/admission-operations.js";
import { createAuthorizer } from "../../../dist/persistence/authz.js";
import { canonicalDigest } from "../../../dist/persistence/jcs.js";
import {
  AT, assessment, candidate, collections, decisionSet, determination, id, policy,
  publishIntake, reassessment, rev, review,
} from "./fixtures.mjs";

const LATER = "2026-03-02T10:00:00.000Z";
const decisionPin = record => ({ decisionId: record.decisionId, decisionRevisionId: record.revisionId });
const accessPin = record => ({
  determinationId: record.determinationId, determinationRevisionId: record.revisionId,
});

async function revision(store, revisionId) {
  return store.read(async reader => (await reader.revision(revisionId))?.record);
}

async function setup(store, config = collections(), collection = config.core) {
  let at = AT;
  const options = { store, authorizer: config.authorizer, clock: () => at };
  const ops = createAdmissionOperations(options);
  const curation = createAdmissionCuration(options);

  function call(method, handle, record, operationRef) {
    const service = method in ops ? ops : curation;
    return service[method](handle.actor, handle.grant, { operationRef, record });
  }

  async function commit(method, handle, record, operationRef, effects = [record]) {
    const before = await store.read(reader => reader.counts());
    const result = await call(method, handle, record, operationRef);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.deepEqual(result.receipt.revisions.map(row => row.revisionId), effects.map(row => row.revisionId));
    await store.read(async reader => {
      const after = await reader.counts();
      assert.equal(after.revisions, before.revisions + effects.length);
      assert.equal(after.events, before.events + effects.length);
      assert.equal(after.operations, before.operations + 1);
      const { sequence, ...receipt } = await reader.operation(operationRef);
      assert.equal(sequence, after.operations);
      assert.deepEqual(receipt, result.receipt);
      const events = await reader.listEvents(before.events, effects.length);
      assert.deepEqual(events.map(event => event.target.revisionId), effects.map(row => row.revisionId));
      for (const effect of effects) assert.deepEqual((await reader.revision(effect.revisionId)).record, effect);
    });
  }

  async function refuse(method, handle, record, operationRef, code) {
    const before = await store.read(reader => reader.counts());
    const result = await call(method, handle, record, operationRef);
    assert.equal(result.error?.code, code, JSON.stringify(result));
    await store.read(async reader => {
      assert.deepEqual(await reader.counts(), before);
      assert.equal(await reader.operation(operationRef), null);
      assert.equal(await reader.revision(record.revisionId), null);
    });
  }

  const published = policy({ collection });
  await commit("publishPolicy", collection.decide, published, "policy");
  async function submit(overrides = {}) {
    const record = candidate({ collection, withoutIntake: !overrides.run, ...overrides });
    await commit("submit", collection.submit, record, "submit:" + record.revisionId);
    return { collection, policy: published, candidate: record, ...overrides };
  }
  return { core: config.core, commit, refuse, submit, published, setTime(value) { at = value; } };
}

async function searchAll(store, recordType) {
  const items = [];
  let cursor;
  do {
    const page = await searchAdmission(store, { recordType, cursor, asOf: LATER });
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return items;
}

/** Register the same Contract 3 history cases against any isolated store factory. */
export function register(open, label = open.name) {
  test(label + " §41.10 unknown access blocks Core and leaves the candidate open", async t => {
    const store = await open(t);
    const s = await setup(store);
    const { core } = s;
    const run = await publishIntake(store);
    const options = await s.submit({ run });
    const unknown = determination({ ...options, result: "unknown" });
    await s.commit("determine", core.determine, unknown, "unknown-access");
    const proposed = decisionSet("core", options);
    // Keep the Core request structurally valid but pin the actual unknown revision.
    proposed.decision.disposition.core.access = { ...accessPin(unknown), result: "allowed" };
    await s.refuse("decide", core.decide, proposed.decision, "unknown-core", "invalid-record");
    assert.equal(await getArchiveRecord(store, proposed.archives[0].archiveRecordId), null);
    const deferred = decisionSet("deferred", { ...options, serial: 2 }).decision;
    await s.commit("decide", core.decide, deferred, "defer");
    assert.equal(deferred.disposition.state, "open");
    assert.ok(deferred.disposition.openConditions.length);
    assert.ok((await searchAll(store, "intake-disposition")).some(row => row.revisionId === run.intake.intakeRevisionId));
  });

  test(label + " §41.11 conflicting authenticity evidence and uncertainty survive the decision", async t => {
    const store = await open(t);
    const s = await setup(store);
    const { core } = s;
    const options = await s.submit();
    const evidence = [301, 302].map(n => ({ kind: "evidence", evidenceId: id("evidence", n) }));
    const conflicts = [{
      description: "The release notes and the publisher statement disagree about authorship.",
      evidence, effect: "Publisher attribution remains unresolved.",
    }];
    const uncertainty = ["Neither source independently authenticates the checkpoint."];
    const record = {
      ...decisionSet("deferred", options).decision, evidence, conflicts, uncertainty,
    };
    await s.commit("decide", core.decide, record, "conflicting-authenticity");
    const saved = await revision(store, record.revisionId);
    assert.deepEqual(saved.conflicts, conflicts);
    assert.deepEqual(saved.uncertainty, uncertainty);
  });

  test(label + " §41.12 integrity mismatch stays separate from the reference fingerprint", async t => {
    const store = await open(t);
    const s = await setup(store);
    const { core } = s;
    const reference = canonicalDigest(0);
    const observed = canonicalDigest(1);
    const run = await publishIntake(store, {
      public: "Integrity mismatch against the pinned entry: expected " + reference +
        ", observed " + observed + ". Two source reports prefer the observed digest.",
    });
    const options = await s.submit({ run });
    const record = decisionSet("declined", options).decision;
    const finding = run.findings.public[0];
    record.findings[0] = {
      findingId: finding.findingId, findingRevisionId: finding.revisionId,
      concern: "integrity", treatment: "Keep the mismatch and the pinned reference.",
    };
    await s.commit("decide", core.decide, record, "integrity-mismatch");
    assert.deepEqual(await revision(store, finding.revisionId), finding);
    const savedManifest = await revision(store, run.parts[0].revisionId);
    assert.deepEqual(savedManifest, run.parts[0]);
    assert.deepEqual(savedManifest.components[0].fingerprints, [{ algorithm: "sha-256", digest: reference }]);
  });

  test(label + " §41.14 an effective policy change requires explicit new review and preserves the old pin", async t => {
    const store = await open(t);
    const s = await setup(store);
    const { core } = s;
    const options = await s.submit();
    const prior = decisionSet("declined", options).decision;
    const nextOptions = await s.submit({ serial: 2 });
    const nextPolicy = policy({}, {
      revisionId: rev(201), previousRevisionId: s.published.revisionId,
      revisionReason: "Updated significance criteria.", policyVersion: "2026.2", effectiveFrom: LATER,
    });
    await s.commit("publishPolicy", core.decide, nextPolicy, "scheduled-policy");
    await s.commit("decide", core.decide, prior, "before-effective");
    s.setTime(LATER);
    const reconsideration = reassessment({ decision: prior, at: LATER }, {
      trigger: "policy-change", reason: "Significance criteria changed.",
    });
    await s.commit("reassess", core.submit, reconsideration, "policy-reassessment");
    const stale = decisionSet("deferred", { ...nextOptions, at: LATER }).decision;
    await s.refuse("decide", core.decide, stale, "old-policy", "stale-revision");
    const currentOptions = { ...nextOptions, policy: nextPolicy, at: LATER };
    const newReview = review(currentOptions, { assessments: [] });
    await s.commit("review", core.decide, newReview, "new-policy-review");
    const current = decisionSet("deferred", currentOptions).decision;
    current.reviews = [{ reviewId: newReview.reviewId, reviewRevisionId: newReview.revisionId }];
    await s.commit("decide", core.decide, current, "new-policy-decision");
    assert.deepEqual(await revision(store, prior.revisionId), prior);
    assert.deepEqual(await revision(store, s.published.revisionId), s.published);
  });

  test(label + " §41.15 reconsideration links new review and evidence to the decline and rejects a stale prior", async t => {
    const store = await open(t);
    const s = await setup(store);
    const { core } = s;
    const options = await s.submit();
    const prior = decisionSet("declined", options).decision;
    await s.commit("decide", core.decide, prior, "decline");
    const newer = { ...options, serial: 2, prior };
    const request = reassessment({ ...newer, decision: prior });
    await s.commit("reassess", core.submit, request, "new-evidence");
    const a = assessment(newer, { evidence: request.evidence });
    await s.commit("assess", core.decide, a, "reconsider-assess");
    const r = review({ ...newer, assessment: a }, { evidence: request.evidence });
    await s.commit("review", core.decide, r, "reconsider-review");
    const record = decisionSet("deferred", newer).decision;
    record.evidence = request.evidence;
    record.reviews = [{ reviewId: r.reviewId, reviewRevisionId: r.revisionId }];
    await s.commit("decide", core.decide, record, "reconsider");
    assert.deepEqual(record.prior, {
      ...decisionPin(prior), relation: "reconsiders", reason: "New evidence arrived.",
    });
    const stale = decisionSet("deferred", { ...newer, serial: 3 }).decision;
    await s.refuse("decide", core.decide, stale, "fork-decline", "stale-revision");
    await s.refuse("reassess", core.submit, reassessment({ ...newer, serial: 3, decision: prior }),
      "stale-reassessment", "stale-revision");
    assert.deepEqual(await revision(store, prior.revisionId), prior);
    assert.deepEqual((await searchAll(store, "admission-decision")).map(row => row.revisionId),
      [prior.revisionId, record.revisionId]);
  });

  test(label + " §41.16 recusal requires an authorized designated replacement", async t => {
    const store = await open(t);
    const config = collections();
    const { other, admission, grants } = config;
    const replacement = {
      actor: { id: "replacement" },
      grant: { ...other.decide.grant, id: "replacement-grant", actorId: "replacement" },
    };
    admission.collections[0].curators.push(replacement.actor.id);
    config.authorizer = createAuthorizer([...grants, replacement.grant], admission);
    const s = await setup(store, config, other);
    const options = await s.submit();
    const record = decisionSet("declined", options).decision;
    record.recusals = [{
      actorId: other.curator, conflict: "Contributor to the release.", scope: record.scope,
      replacement: { kind: "designated", actorId: replacement.actor.id, process: "Collection charter." },
    }];
    await s.refuse("decide", other.decide, record, "recused", "invalid-record");
    record.authority = {
      ...record.authority, actorId: replacement.actor.id, capabilityId: replacement.grant.id,
    };
    await s.refuse("decide", { actor: replacement.actor, grant: other.decide.grant },
      record, "ungranted-replacement", "denied");
    await s.refuse("decide", config.core.decide, record, "foreign-collection", "denied");
    await s.commit("decide", replacement, record, "designated-replacement");
  });

  for (const result of ["denied", "restricted"]) {
    test(label + " §41.17–18 " + result + " supersedes an exact-scope allowance under another ID", async t => {
      const store = await open(t);
      const s = await setup(store);
      const { core } = s;
      const run = await publishIntake(store);
      const options = await s.submit({ run });
      const initial = decisionSet("core", options);
      const allowed = initial.determination;
      await s.commit("determine", core.determine, allowed, "allow");
      await s.commit("decide", core.decide, initial.decision, "admit", initial.records);
      const [archive] = initial.archives;
      const archiveId = archive.archiveRecordId;
      const [staleIndex] = await searchAll(store, "core-archive-record");
      assert.equal(staleIndex?.latestAccess?.result, "allowed");
      assert.equal(staleIndex.revisionId, archive.revisionId);

      s.setTime(LATER);
      const changed = determination({ ...options, serial: 2, at: LATER, result, previous: allowed }, {
        basis: { grounds: ["privacy"], statement: "An operator received a privacy restriction.",
          evidence: allowed.basis.evidence },
      });
      assert.notEqual(changed.determinationId, allowed.determinationId);
      assert.deepEqual(changed.scope, allowed.scope);
      await s.commit("determine", core.determine, changed, "change-access");
      const second = await s.submit({ run, serial: 2, at: LATER });
      const stale = decisionSet("core", { ...second, determination: allowed });
      await s.refuse("decide", core.decide, stale.decision, "stale-allowance", "stale-revision");
      assert.equal(await getArchiveRecord(store, stale.archives[0].archiveRecordId), null);

      const followUp = reassessment({ ...options, decision: initial.decision, at: LATER }, {
        trigger: "access-change", access: accessPin(changed), reason: "Reassess under the privacy restriction.",
      });
      await s.commit("reassess", core.submit, followUp, "reassess-access");
      const current = { determinationId: changed.determinationId, revisionId: changed.revisionId, result };
      const historical = { determinationRevisionId: allowed.revisionId };
      const [indexed] = await searchAll(store, "core-archive-record");
      assert.deepEqual(indexed.latestAccess, current);
      assert.deepEqual(indexed.historicalAccessPin, historical);
      const determinations = await searchAll(store, "access-determination");
      assert.deepEqual(determinations.map(row => [row.revisionId, row.current]),
        [[allowed.revisionId, false], [changed.revisionId, true]]);
      const inspect = await getArchiveRecord(store, archiveId, { asOf: LATER });
      assert.deepEqual(inspect.latestAccess, current);
      assert.deepEqual(inspect.historicalAccessPin, historical);
      assert.deepEqual(inspect.decision, { decisionRevisionId: initial.decision.revisionId, outcome: "core" });
      assert.deepEqual(inspect.intake, { intakeRevisionId: run.intake.intakeRevisionId, verified: true });
      assert.equal(staleIndex.latestAccess.result, "allowed");
      assert.deepEqual(await revision(store, archive.revisionId), archive);
      assert.deepEqual(await revision(store, initial.decision.revisionId), initial.decision);
      assert.ok((await searchAll(store, "intake-disposition")).some(row => row.revisionId === run.intake.intakeRevisionId));
    });
  }

  test(label + " §41.19 one operator's deletion request preserves admission evidence and leaves independent copies unresolved",
    async t => {
      const store = await open(t);
      const s = await setup(store);
      const { core } = s;
      const run = await publishIntake(store);
      const options = await s.submit({ run });
      const initial = decisionSet("declined", options).decision;
      await s.commit("decide", core.decide, initial, "decline");
      const deletionRequest = reassessment({ ...options, decision: initial }, {
        reason: "Operator A received a local deletion request. The status of independent copies is unknown.",
        trigger: "rights-change",
      });
      await s.commit("reassess", core.submit, deletionRequest, "local-deletion-request");
      assert.deepEqual(await revision(store, initial.revisionId), initial);
      assert.deepEqual(await revision(store, run.intake.intakeRevisionId), run.disposition);
      assert.equal((await revision(store, deletionRequest.revisionId)).effectOnPriorDecision, "none");
      assert.ok((await searchAll(store, "intake-disposition")).some(row => row.revisionId === run.intake.intakeRevisionId));
      assert.deepEqual((await searchAll(store, "admission-decision")).map(row => row.revisionId), [initial.revisionId]);
    });
}
