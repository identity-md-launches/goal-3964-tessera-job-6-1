/**
 * §41 row 20 and admission transaction conformance.
 * register(open) registers the same cases for memory, PGlite and live PostgreSQL.
 * open(t) must return a fresh Store and arrange its cleanup with t.after().
 * Decisions and withdrawals use createAdmissionOperations. The remaining
 * operations use the existing public createAdmissionCuration service.
 * No admission append helper seeds a decision.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createAdmissionCuration } from "../../../dist/persistence/admission-curation.js";
import { createAdmissionOperations } from "../../../dist/persistence/admission-operations.js";
import { privateAdmissionEvidence } from "../../../dist/persistence/admission-private.js";
import { admissionSubjectIdOf } from "../../../dist/persistence/admission-store.js";
import { createAuthorizer } from "../../../dist/persistence/authz.js";
import { PersistenceError } from "../../../dist/persistence/contracts.js";
import { claimIntake, intakeClaim } from "../../../dist/persistence/intake-state.js";
import { canonicalDigest } from "../../../dist/persistence/jcs.js";
import {
  AT, candidate, collections, decisionSet, determination, policy, publishIntake,
  reassessment, rev,
} from "./fixtures.mjs";

const METHODS = ["submit", "decide", "determine", "withdraw", "reassess"];
const clock = () => AT;

function succeeded(result) {
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  return result;
}

function refused(result, code, status) {
  assert.equal(result.error?.code, code, JSON.stringify(result));
  if (status) assert.equal(result.status, status, JSON.stringify(result));
  return result;
}

function service(store, config, overrides = {}) {
  const options = { store, authorizer: config.authorizer, clock, ...overrides };
  return { ...createAdmissionCuration(options), ...createAdmissionOperations(options) };
}

function invoke(api, name, handle, request) {
  assert.equal(typeof api[name], "function", `Public admission service must expose ${name}`);
  return api[name](handle.actor, handle.grant, structuredClone(request));
}

function curation(store, config) {
  return createAdmissionCuration({ store, authorizer: config.authorizer, clock });
}

function extendedCollections() {
  const config = collections();
  const { other } = config;
  // A second *authorized* actor ensures a replay conflict is not merely a
  // preauthorization refusal. Core has just its one designated authority.
  config.admission.collections[0].curators.push("second-curator");
  const alternate = {};
  for (const [name, action] of [["submit", "admission.submit"], ["decide", "admission.decide"],
    ["determine", "access.determine"]]) {
    const grant = { ...other[name].grant, id: "second-" + name, actorId: "second-curator", actions: [action] };
    alternate[name] = { actor: { id: grant.actorId }, grant };
    config.grants.push(grant);
  }
  config.authorizer = createAuthorizer(config.grants, config.admission);
  return { config, alternate };
}

async function setup(t, open, { config = collections(), collection = config.core, gaps = false } = {}) {
  const store = await open(t);
  const api = service(store, config);
  const curate = curation(store, config);
  const run = await publishIntake(store, { public: true, sealed: true, restricted: true,
    ...(gaps ? { publicGaps: 1, sealedGaps: 1 } : {}) });
  const published = policy({ collection });
  const submitted = candidate({ collection, run });
  succeeded(await curate.publishPolicy(collection.decide.actor, collection.decide.grant,
    { operationRef: "setup-policy", record: published }));
  succeeded(await curate.submit(collection.submit.actor, collection.submit.grant,
    { operationRef: "setup-submit", record: submitted }));
  return { store, api, curate, config, collection, run, published, submitted };
}

function set(s, outcome = "declined", options = {}) {
  const plan = decisionSet(outcome, { collection: s.collection, run: s.run,
    policy: s.published, candidate: s.submitted, ...options });
  // Withdrawal is still a decision about this verified intake. The fixture's
  // minimal withdrawal omits citations; supply the public observations here.
  if (outcome === "withdrawn") plan.decision.findings = decisionSet("declined", {
    collection: s.collection, run: s.run, policy: s.published, candidate: s.submitted, ...options,
  }).decision.findings;
  return plan;
}

async function publishAccess(s, record = determination({ collection: s.collection, run: s.run })) {
  succeeded(await s.curate.determine(s.collection.determine.actor, s.collection.determine.grant,
    { operationRef: "setup-access-" + record.revisionId, record }));
  return record;
}

async function operation(s, name) {
  const { collection, run, published, submitted } = s;
  const options = { collection, run, serial: 20, policy: published, candidate: submitted };
  switch (name) {
    case "submit": return { handle: collection.submit, record: candidate(options) };
    case "determine": return { handle: collection.determine, record: determination(options) };
    case "decide": return { handle: collection.decide, record: set(s, "declined", { serial: 20 }).decision };
    case "withdraw": return { handle: collection.submit, record: set(s, "withdrawn", { serial: 20 }).decision };
    case "reassess": {
      const previous = set(s, "declined").decision;
      succeeded(await invoke(s.api, "decide", collection.decide, { operationRef: "setup-prior", record: previous }));
      return { handle: collection.submit, record: reassessment({ ...options, decision: previous }) };
    }
    default: assert.fail("Unknown operation");
  }
}

async function all(reader, method) {
  const items = [];
  for (;;) {
    const page = await reader[method](items.at(-1)?.sequence ?? 0, 100);
    items.push(...page);
    if (page.length < 100) return items;
  }
}

// Also compare heads and the private request claim: counts alone can miss
// a changed head, an orphan seal citation, or a settled claim without a receipt.
async function snapshotTx(tx, probes = []) {
  const rows = await all(tx, "listRevisions");
  const operations = await all(tx, "listOperations");
  const events = await all(tx, "listEvents");
  const subjects = [...new Set([...rows.map(row => row.subjectId),
    ...probes.map(probe => probe.record && admissionSubjectIdOf(probe.record)).filter(Boolean)])].sort();
  const refs = [...new Set([...operations.map(entry => entry.operationRef),
    ...probes.map(probe => probe.operationRef)])].sort();
  const decisions = [...new Set([...rows.filter(row => row.recordType === "admission-decision").map(row => row.revisionId),
    ...probes.filter(probe => probe.record?.recordType === "admission-decision").map(probe => probe.record.revisionId)])].sort();
  return {
    counts: await tx.counts(), rows, operations, events,
    heads: await Promise.all(subjects.map(async id => [id, await tx.head(id)])),
    claims: await Promise.all(refs.map(async ref => [ref, await intakeClaim(tx, ref)])),
    evidence: await Promise.all(decisions.map(async id => [id, await privateAdmissionEvidence(tx, id)])),
  };
}

const snapshot = (store, probes) => store.transact(tx => snapshotTx(tx, probes));

async function unchanged(s, before, probes) {
  assert.deepEqual(await snapshot(s.store, probes), before, "A refused operation changed durable state");
  for (const probe of probes) {
    assert.deepEqual(await s.api.status(probe.operationRef), { status: "unknown" });
  }
}

async function committed(s, result, before, records) {
  succeeded(result);
  const { receipt } = result;
  const state = await snapshot(s.store);
  const rows = state.rows.filter(row => row.operationRef === receipt.operationRef);
  const events = state.events.filter(event => event.operationRef === receipt.operationRef);
  const entries = state.operations.filter(entry => entry.operationRef === receipt.operationRef);
  assert.equal(rows.length, records.length);
  assert.deepEqual(rows.map(row => row.revisionId).sort(), records.map(record => record.revisionId).sort());
  assert.equal(entries.length, 1);
  const { sequence: _sequence, ...storedReceipt } = entries[0];
  assert.deepEqual(storedReceipt, receipt);
  assert.equal(events.length, rows.length, "Exactly one event must be stored for each revision");
  assert.equal(receipt.revisions.length, rows.length);
  assert.equal(receipt.events.first, before.counts.events + 1);
  assert.equal(receipt.events.last, before.counts.events + rows.length);
  for (const [index, reference] of receipt.revisions.entries()) {
    const row = rows.find(row => row.revisionId === reference.revisionId);
    assert.ok(row);
    const expected = records.find(record => record.revisionId === row.revisionId);
    const fields = "archiveClass" in expected
      ? ["recordType", "archiveClass", "collectionId", "candidate", "policy", "decision", "subject", "scope", "links",
        ...(expected.archiveClass === "core" ? ["intake", "access", "publicDownload", "incompleteCoverage", "coverage"] : ["files"])]
      : Object.keys(expected);
    for (const field of fields) assert.deepEqual(structuredClone(row.record[field]), structuredClone(expected[field]),
      `Persisted ${row.recordType}.${field}`);
    assert.equal(row.sha256, canonicalDigest(row.record));
    assert.equal(row.subjectId, reference.subjectId);
    assert.equal(row.recordType, reference.recordType);
    assert.equal(row.previousRevisionId, reference.previousRevisionId);
    assert.deepEqual(events[index].target, reference);
    assert.equal(events[index].sequence, receipt.events.first + index);
    assert.equal(events[index].actorId, receipt.actorId);
    assert.equal(events[index].capabilityId, receipt.capabilityId);
    assert.equal(events[index].at, receipt.committedAt);
    assert.equal(events[index].evidenceRef, null);
    assert.deepEqual(state.heads.find(([id]) => id === row.subjectId)?.[1]?.revisionId, row.revisionId);
  }
  assert.equal(state.counts.revisions, before.counts.revisions + rows.length);
  const previousSubjects = new Set(before.rows.map(row => row.subjectId));
  assert.equal(state.counts.subjects, before.counts.subjects + rows.filter(row => !previousSubjects.has(row.subjectId)).length);
  assert.equal(state.counts.events, before.counts.events + rows.length);
  assert.equal(state.counts.operations, before.counts.operations + 1);
  const claim = state.claims.find(([ref]) => ref === receipt.operationRef)?.[1];
  assert.ok(claim?.settledAt);
  assert.equal(claim.receiptDigest, canonicalDigest(receipt));
  for (const row of rows.filter(row => row.recordType === "admission-decision")) {
    const evidence = state.evidence.find(([id]) => id === row.revisionId)?.[1];
    assert.equal(evidence?.decisionRevisionId, row.revisionId);
    assert.equal(evidence?.intakeOperationRef, s.run.operationRef);
    assert.deepEqual(evidence?.findings, await s.run.readWithheld());
  }
  assert.deepEqual(await s.api.status(receipt.operationRef), { status: "succeeded", receipt });
  return state;
}

function changePublic(record) {
  const edited = structuredClone(record);
  switch (record.recordType) {
    case "archive-candidate": edited.proposedScope += " With release notes."; break;
    case "access-determination": edited.basis.statement += " Updated basis."; break;
    case "admission-reassessment": edited.reason += " Updated reason."; break;
    default: edited.rationale += " Updated rationale.";
  }
  return edited;
}

/** Registers cases only; importing this module opens no store and runs no tests. */
export function register(open) {
  assert.equal(typeof open, "function");

  test("atomicity: public admission services expose all five admission operations and status", async t => {
    const api = service(await open(t), collections());
    for (const name of [...METHODS, "status"]) assert.equal(typeof api[name], "function", name);
  });

  for (const name of METHODS) {
    test(`§41 row 20: ${name} lost response resolves by status and replays its original receipt`, async t => {
      const { config, alternate } = extendedCollections();
      const s = await setup(t, open, { config, collection: config.other });
      const { handle, record } = await operation(s, name);
      const request = { operationRef: "timeout-" + name, record };
      const before = await snapshot(s.store, [request]);
      const disconnected = new Error("Test transport dropped the response after commit");
      let original;
      // The transport drops the product reply only after the real operation has
      // returned from COMMIT. No fake receipt or successful mock store is used.
      await assert.rejects(async () => {
        original = succeeded(await invoke(s.api, name, handle, request));
        throw disconnected;
      }, error => error === disconnected);
      assert.equal(original.replayed, false);
      assert.equal(original.receipt.actorId, handle.actor.id);
      assert.equal(original.receipt.capabilityId, handle.grant.id);
      assert.equal(original.receipt.operationRef, request.operationRef);
      const durable = await committed(s, original, before, [record]);
      const status = await s.api.status(request.operationRef);
      assert.deepEqual(status, { status: "succeeded", receipt: original.receipt });
      for (let i = 0; i < 2; i++) {
        const replay = succeeded(await invoke(s.api, name, handle, request));
        assert.equal(replay.replayed, true);
        assert.deepEqual(replay.receipt, original.receipt);
      }
      refused(await invoke(s.api, name, handle, { ...request, record: changePublic(record) }),
        "operation-ref-reused", "conflict");
      const alternateHandle = alternate[name === "withdraw" || name === "reassess" ? "submit" : name];
      refused(await invoke(s.api, name, alternateHandle, request), "operation-ref-reused", "conflict");
      if (name === "decide" || name === "withdraw") {
        const [finding] = s.run.findings.sealed;
        const privateIncompleteCoverage = [{ findingId: finding.findingId, findingRevisionId: finding.revisionId,
          clauseKey: "limited", coverage: "incomplete", statement: "Changed private request canary." }];
        refused(await invoke(s.api, name, handle, { ...request, privateIncompleteCoverage }),
          "operation-ref-reused", "conflict");
      }
      assert.deepEqual(await snapshot(s.store, [request]), durable);
    });

    test(`atomicity: ${name} rejects unauthorized, unissued, wrong, expired and foreign grants without writes`, async t => {
      const s = await setup(t, open);
      const { record, handle } = await operation(s, name);
      const request = { operationRef: "denied-" + name, record };
      const before = await snapshot(s.store, [request]);
      const wrong = name === "determine" ? s.collection.decide : s.collection.determine;
      const foreign = s.config.other[name === "withdraw" || name === "reassess" ? "submit" : name];
      for (const presented of [
        { actor: { id: "unauthorized-actor" }, grant: handle.grant },
        { actor: handle.actor, grant: { ...handle.grant } }, wrong, foreign,
      ]) refused(await invoke(s.api, name, presented, request), "denied", "denied");
      const expired = { ...handle.grant, expiresAt: AT };
      const authorizer = createAuthorizer(s.config.grants.map(grant => grant === handle.grant ? expired : grant),
        s.config.admission);
      refused(await invoke(service(s.store, s.config, { authorizer }), name,
        { actor: handle.actor, grant: expired }, request), "denied", "denied");
      await unchanged(s, before, [request]);
    });

    test(`atomicity: ${name} rechecks grant expiry inside the writer transaction`, async t => {
      const s = await setup(t, open);
      const { record, handle } = await operation(s, name);
      const request = { operationRef: "expires-in-transaction-" + name, record };
      const before = await snapshot(s.store, [request]);
      const expiry = "2026-03-01T10:00:01.000Z";
      const grant = { ...handle.grant, expiresAt: expiry };
      const authorizer = createAuthorizer(s.config.grants.map(old => old === handle.grant ? grant : old), s.config.admission);
      let calls = 0;
      const api = service(s.store, s.config, { authorizer, clock: () => ++calls === 1 ? AT : expiry });
      refused(await invoke(api, name, { actor: handle.actor, grant }, request), "denied", "denied");
      assert.ok(calls >= 2, "Grant must be checked again in the transaction");
      await unchanged(s, before, [request]);
    });
  }

  test("atomicity: an authorized non-submitter cannot withdraw another actor's candidate", async t => {
    const { config, alternate } = extendedCollections();
    const s = await setup(t, open, { config, collection: config.other });
    const record = set(s, "withdrawn").decision;
    record.authority.actorId = alternate.submit.actor.id;
    record.authority.capabilityId = alternate.submit.grant.id;
    const request = { operationRef: "non-submitter-withdrawal", record };
    const before = await snapshot(s.store, [request]);
    refused(await invoke(s.api, "withdraw", alternate.submit, request), "denied", "denied");
    await unchanged(s, before, [request]);
  });

  test("atomicity: a collection grant cannot decide using foreign policy or candidate pins", async t => {
    const s = await setup(t, open);
    const foreign = s.config.other;
    const foreignPolicy = policy({ collection: foreign });
    const foreignCandidate = candidate({ collection: foreign, run: s.run });
    succeeded(await s.curate.publishPolicy(foreign.decide.actor, foreign.decide.grant,
      { operationRef: "foreign-policy", record: foreignPolicy }));
    succeeded(await s.curate.submit(foreign.submit.actor, foreign.submit.grant,
      { operationRef: "foreign-candidate", record: foreignCandidate }));
    for (const [name, field] of [["policy", {
      policyId: foreignPolicy.policyId, policyRevisionId: foreignPolicy.revisionId,
      policyVersion: foreignPolicy.policyVersion, clauseKeys: ["significance"],
    }], ["candidate", { candidateId: foreignCandidate.candidateId, candidateRevisionId: foreignCandidate.revisionId }]]) {
      const record = { ...set(s).decision, [name]: field };
      const request = { operationRef: "foreign-pin-" + name, record };
      const before = await snapshot(s.store, [request]);
      refused(await invoke(s.api, "decide", s.collection.decide, request), "stale-revision", "conflict");
      await unchanged(s, before, [request]);
    }
  });

  for (const head of ["policy", "candidate", "prior"]) {
    test(`atomicity: decision rechecks the ${head} head after an intervening commit`, async t => {
      const s = await setup(t, open);
      let prior;
      if (head === "prior") {
        prior = set(s).decision;
        succeeded(await invoke(s.api, "decide", s.collection.decide, { operationRef: "prior-first", record: prior }));
      }
      const request = { operationRef: "stale-" + head, record: set(s, "declined", { serial: 2, prior }).decision };
      let before;
      let intervened = false;
      const store = { ...s.store, async transact(work) {
        if (!intervened) {
          intervened = true;
          if (head === "prior") {
            succeeded(await invoke(s.api, "decide", s.collection.decide,
              { operationRef: "prior-second", record: set(s, "deferred", { serial: 3, prior }).decision }));
          } else {
            const record = structuredClone(head === "policy" ? s.published : s.submitted);
            record.previousRevisionId = record.revisionId;
            record.revisionId = rev(90001);
            record.revisionReason = "Updated while decision was pending.";
            if (head === "policy") record.policyVersion = "2026.2";
            const handle = head === "policy" ? s.collection.decide : s.collection.submit;
            succeeded(await s.curate[head === "policy" ? "publishPolicy" : "submit"](handle.actor, handle.grant,
              { operationRef: "intervening-" + head, record }));
          }
          before = await snapshot(s.store, [request]);
        }
        return s.store.transact(work);
      } };
      refused(await invoke(service(store, s.config), "decide", s.collection.decide, request), "stale-revision", "conflict");
      assert.equal(intervened, true);
      await unchanged(s, before, [request]);
    });
  }

  test("atomicity: an original decision replays after policy, candidate and prior decision advance", async t => {
    const s = await setup(t, open);
    const request = { operationRef: "original-decision", record: set(s).decision };
    const first = succeeded(await invoke(s.api, "decide", s.collection.decide, request));
    succeeded(await invoke(s.api, "decide", s.collection.decide,
      { operationRef: "later-decision", record: set(s, "deferred", { serial: 2, prior: request.record }).decision }));
    for (const [method, handle, original] of [["publishPolicy", s.collection.decide, s.published],
      ["submit", s.collection.submit, s.submitted]]) {
      const record = { ...original, previousRevisionId: original.revisionId, revisionId: rev(method === "submit" ? 90002 : 90003),
        revisionReason: "Later information." };
      if (method === "publishPolicy") record.policyVersion = "2026.2";
      succeeded(await s.curate[method](handle.actor, handle.grant, { operationRef: "later-" + method, record }));
    }
    const before = await snapshot(s.store, [request]);
    const replay = succeeded(await invoke(s.api, "decide", s.collection.decide, request));
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.receipt, first.receipt);
    assert.deepEqual(await snapshot(s.store, [request]), before);
  });

  test("atomicity: six distinct decision IDs race on one candidate; one wins and every loser conflicts", async t => {
    const s = await setup(t, open);
    const requests = Array.from({ length: 6 }, (_, index) => ({ operationRef: "race-" + index,
      record: set(s, index % 2 ? "deferred" : "declined", { serial: index + 2 }).decision }));
    assert.equal(new Set(requests.map(request => request.record.decisionId)).size, requests.length);
    const before = await snapshot(s.store, requests);
    const results = await Promise.all(requests.map(request => invoke(s.api, "decide", s.collection.decide, request)));
    const winners = results.map((result, index) => ({ result, index })).filter(({ result }) => result.status === "succeeded");
    assert.equal(winners.length, 1, JSON.stringify(results));
    const winner = winners[0];
    assert.equal(winner.result.replayed, false);
    await committed(s, winner.result, before, [requests[winner.index].record]);
    for (let index = 0; index < results.length; index++) {
      if (index === winner.index) continue;
      refused(results[index], "stale-revision", "conflict");
      assert.deepEqual(await s.api.status(requests[index].operationRef), { status: "unknown" });
      await s.store.transact(async tx => {
        assert.equal(await tx.revision(requests[index].record.revisionId), null);
        assert.equal(await tx.head(requests[index].record.decisionId), null);
        assert.equal(await intakeClaim(tx, requests[index].operationRef), null);
        assert.equal(await privateAdmissionEvidence(tx, requests[index].record.revisionId), null);
      });
    }
    const durable = await snapshot(s.store, requests);
    const retry = succeeded(await invoke(s.api, "decide", s.collection.decide, requests[winner.index]));
    assert.equal(retry.replayed, true);
    assert.deepEqual(retry.receipt, winner.result.receipt);
    assert.deepEqual(await snapshot(s.store, requests), durable);
  });

  test("§41 row 20: lost database COMMIT reply recovers the durable decision through status", async t => {
    const s = await setup(t, open);
    const request = { operationRef: "lost-commit-reply", record: set(s).decision };
    const before = await snapshot(s.store, [request]);
    let actual;
    let dropped = 0;
    const store = { ...s.store, async transact(work) {
      const result = await s.store.transact(work);
      actual = result;
      dropped++;
      throw new PersistenceError("unavailable", "Lost COMMIT reply canary");
    } };
    const result = await invoke(service(store, s.config), "decide", s.collection.decide, request);
    assert.equal(dropped, 1);
    succeeded(actual);
    assert.equal(actual.replayed, false);
    const durable = await committed(s, actual, before, [request.record]);
    const replay = succeeded(await invoke(s.api, "decide", s.collection.decide, request));
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.receipt, actual.receipt);
    assert.deepEqual(await snapshot(s.store, [request]), durable);
    // A backend may surface an ambiguous unavailable reply or recover it
    // immediately. It must never classify a durable commit as invalid input.
    if (result.status === "succeeded") {
      assert.equal(result.replayed, true);
      assert.deepEqual(result.receipt, actual.receipt);
    } else refused(result, "unavailable");
  });

  for (const outcome of ["declined", "both"]) {
    for (const point of ["private-evidence", "before-commit"]) {
      test(`atomicity: ${outcome} failure at ${point} rolls back public rows, private evidence, receipt and events`, async t => {
        const s = await setup(t, open);
        const access = outcome === "both" ? await publishAccess(s) : undefined;
        const plan = set(s, outcome, { determination: access });
        const request = { operationRef: "fail-" + outcome + "-" + point, record: plan.decision };
        const probes = [request, ...plan.archives.map(record => ({ operationRef: request.operationRef, record }))];
        const before = await snapshot(s.store, probes);
        let reached = false;
        let staged;
        const store = { ...s.store, transact(work) {
          return s.store.transact(async tx => {
            if (point === "private-evidence") {
              // A real conflicting private write in this transaction makes the
              // decision's evidence append fail AFTER its public rows exist.
              await claimIntake.admission.putEvidence(tx, request.record.revisionId, { injected: "write-conflict" });
              try {
                return await work(tx);
              } catch (error) {
                staged = await snapshotTx(tx, probes);
                reached = staged.rows.some(row => row.revisionId === request.record.revisionId);
                throw error;
              }
            }
            const result = succeeded(await work(tx));
            staged = await snapshotTx(tx, probes);
            assert.ok(staged.operations.some(entry => entry.operationRef === request.operationRef));
            assert.ok(staged.evidence.find(([id]) => id === request.record.revisionId)?.[1]);
            assert.equal(result.receipt.revisions.length, plan.records.length);
            reached = true;
            throw new PersistenceError("unavailable", "Before COMMIT private failure canary");
          });
        } };
        const failure = await invoke(service(store, s.config), "decide", s.collection.decide, request);
        assert.equal(reached, true, `Fault at ${point} must be reached after real writes`);
        refused(failure, point === "private-evidence" ? "operation-ref-reused" : "unavailable");
        const publicRows = staged.rows.filter(row => row.operationRef === request.operationRef);
        assert.equal(publicRows.length, plan.records.length);
        const events = staged.events.filter(event => event.operationRef === request.operationRef);
        assert.equal(events.length, point === "private-evidence" ? 0 : plan.records.length);
        assert.equal(staged.operations.filter(entry => entry.operationRef === request.operationRef).length,
          point === "private-evidence" ? 0 : 1);
        assert.ok(!JSON.stringify(failure).includes("canary"));
        await unchanged(s, before, probes);
        const retry = succeeded(await invoke(s.api, "decide", s.collection.decide, request));
        assert.equal(retry.replayed, false);
        await committed(s, retry, before, plan.records);
        assert.deepEqual(await s.run.read(), s.run.facts, "Rollback or decision must not alter the verified intake");
      });
    }
  }

  test("atomicity: Core private input is bound to retries independently of public input", async t => {
    const s = await setup(t, open, { gaps: true });
    const access = await publishAccess(s);
    const plan = set(s, "core", { determination: access });
    const privateIncompleteCoverage = (await s.run.readWithheld()).filter(finding => finding.concern === "incomplete-coverage")
      .map(finding => ({ findingId: finding.findingId, findingRevisionId: finding.findingRevisionId,
        clauseKey: "limited", coverage: "incomplete", statement: "Private gap justification canary." }));
    assert.equal(privateIncompleteCoverage.length, 1);
    const request = { operationRef: "private-retry", record: plan.decision, privateIncompleteCoverage };
    const before = await snapshot(s.store, [request]);
    const first = succeeded(await invoke(s.api, "decide", s.collection.decide, request));
    const durable = await committed(s, first, before, plan.records);
    const saved = durable.evidence.find(([id]) => id === request.record.revisionId)?.[1];
    assert.deepEqual(saved.privateIncompleteCoverage, privateIncompleteCoverage);
    const replay = succeeded(await invoke(s.api, "decide", s.collection.decide, request));
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.receipt, first.receipt);
    for (const privateInput of [[], [{ ...privateIncompleteCoverage[0], statement: "Changed private justification." }]]) {
      refused(await invoke(s.api, "decide", s.collection.decide, { ...request, privateIncompleteCoverage: privateInput }),
        "operation-ref-reused", "conflict");
    }
    const output = JSON.stringify([first, replay, await s.api.status(request.operationRef)]);
    for (const value of [privateIncompleteCoverage[0].findingId, privateIncompleteCoverage[0].findingRevisionId,
      privateIncompleteCoverage[0].statement]) assert.equal(output.includes(value), false);
    assert.deepEqual(await snapshot(s.store, [request]), durable);
  });

  test("atomicity: a later D-08 denial invalidates a pending Core decision's older allowance", async t => {
    const s = await setup(t, open);
    const allowed = await publishAccess(s);
    const request = { operationRef: "stale-allowance", record: set(s, "core", { determination: allowed }).decision };
    let before;
    let intervened = false;
    const store = { ...s.store, async transact(work) {
      if (!intervened) {
        intervened = true;
        const denied = determination({ collection: s.collection, run: s.run, serial: 2, previous: allowed, result: "denied" });
        await publishAccess(s, denied);
        before = await snapshot(s.store, [request]);
      }
      return s.store.transact(work);
    } };
    refused(await invoke(service(store, s.config), "decide", s.collection.decide, request), "stale-revision", "conflict");
    assert.equal(intervened, true);
    await unchanged(s, before, [request]);
  });
}
