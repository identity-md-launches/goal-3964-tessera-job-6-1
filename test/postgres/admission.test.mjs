// Admission conformance on real PostgreSQL. The four shared suites run unchanged
// against the delivered driver, followed by cases only separate connections and
// separate database schemas can prove. Nothing here is skipped or emulated:
// without TESSERA_PG_URL every case fails in sandbox().
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { getArchiveRecord, searchAdmission } from "../../dist/admission/views.js";
import { createAdmissionCuration } from "../../dist/persistence/admission-curation.js";
import { createAdmissionOperations } from "../../dist/persistence/admission-operations.js";
import {
  inspectPrivateAdmissionCoverage, privateAdmissionEvidence,
} from "../../dist/persistence/admission-private.js";
import { createAuthorizer } from "../../dist/persistence/authz.js";
import { createArchiveService, readArchive } from "../../dist/persistence/export.js";
import { canonicalDigest } from "../../dist/persistence/jcs.js";
import { register as registerAtomicity } from "../support/admission/atomicity.mjs";
import {
  AT, candidate, collections, decisionSet, determination, policy, publishIntake, reassessment,
} from "../support/admission/fixtures.mjs";
import { register as registerHistory } from "../support/admission/history.mjs";
import { register as registerOutcomes } from "../support/admission/outcomes.mjs";
import { register as registerPrivacy } from "../support/admission/privacy.mjs";
import { register as registerR2Access } from "../support/admission/r2-access.mjs";
import { register as registerR2HeldIds } from "../support/admission/r2-held-ids.mjs";
import { register as registerR2Paging } from "../support/admission/r2-paging.mjs";
import { register as registerR2Privacy } from "../support/admission/r2-privacy.mjs";
import { register as registerR2Prose } from "../support/admission/r2-prose.mjs";
import { register as registerR2Reassess } from "../support/admission/r2-reassess.mjs";
import { register as registerR2Recusal } from "../support/admission/r2-recusal.mjs";
import { register as registerR2Retry } from "../support/admission/r2-retry.mjs";
import { bounded, sandbox, waitForWriterLock } from "../support/persistence/real-postgres.mjs";

const options = { timeout: 60_000 };
const clock = () => AT;
const CLI = fileURLToPath(new URL("../../dist/cli/inspect.js", import.meta.url));

/** Every store has its own schema and pool, also when one case opens several. */
const open = async t => (await sandbox(t)).store();

describe("admission outcomes (real PostgreSQL)", { concurrency: false }, () => registerOutcomes(open));
describe("admission history (real PostgreSQL)", { concurrency: false }, () => registerHistory(open, "real PostgreSQL"));
describe("admission atomicity (real PostgreSQL)", { concurrency: false }, () => registerAtomicity(open));
describe("admission privacy (real PostgreSQL)", { concurrency: false }, () => registerPrivacy(open));
// Round 2 repair suites: the same cases the memory and PGlite files run, on the delivered driver.
describe("admission r2 access (real PostgreSQL)", { concurrency: false }, () => registerR2Access(open, "real PostgreSQL"));
describe("admission r2 held-ids (real PostgreSQL)", { concurrency: false }, () => registerR2HeldIds(open, "real PostgreSQL"));
describe("admission r2 paging (real PostgreSQL)", { concurrency: false }, () => registerR2Paging(open, "real PostgreSQL"));
describe("admission r2 privacy (real PostgreSQL)", { concurrency: false }, () => registerR2Privacy(open, "real PostgreSQL"));
describe("admission r2 prose (real PostgreSQL)", { concurrency: false }, () => registerR2Prose(open, "real PostgreSQL"));
describe("admission r2 reassess (real PostgreSQL)", { concurrency: false }, () => registerR2Reassess(open, "real PostgreSQL"));
describe("admission r2 recusal (real PostgreSQL)", { concurrency: false }, () => registerR2Recusal(open, "real PostgreSQL"));
describe("admission r2 retry (real PostgreSQL)", { concurrency: false }, () => registerR2Retry(open, "real PostgreSQL"));

function succeeded(result) {
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  return result;
}

function conflicted(result, code = "stale-revision") {
  assert.equal(result.status, "conflict", JSON.stringify(result));
  assert.equal(result.error.code, code);
}

const services = (store, config) => {
  const shared = { store, authorizer: config.authorizer, clock };
  return { ...createAdmissionCuration(shared), ...createAdmissionOperations(shared) };
};
const call = (api, method, { actor, grant }, request) => api[method](actor, grant, structuredClone(request));

// Every row of every table in the case's schema, the private ones included.
// This sees effects that no public reader returns: claims, seals, evidence,
// discovery links and migration history.
async function tables(client, schema) {
  const { rows } = await client.query("SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename", [schema]);
  const state = {};
  for (const { tablename } of rows) {
    state[tablename] = (await client.query(
      `SELECT to_jsonb(r)::text AS row FROM "${schema}"."${tablename}" r ORDER BY 1`)).rows.map(r => r.row);
  }
  return state;
}

/** Number of rows added per ledger table. Earlier rows must all still be there. */
function added(before, after) {
  const counts = {};
  for (const table of ["tessera_revisions", "tessera_operations", "tessera_events", "tessera_intake_claims",
    "tessera_admission_evidence"]) {
    const old = new Set(before[table] ?? []);
    const rows = after[table] ?? [];
    assert.ok([...old].every(row => rows.includes(row)), `${table} lost or changed a row`);
    counts[table] = rows.length - old.size;
  }
  return counts;
}

// Only delays the commit boundary. SQL, locks, results and errors stay the store's own.
function holdCommit(store, staged, release) {
  return { ...store, transact: fn => store.transact(async tx => {
    const result = await fn(tx);
    staged.release();
    await release.wait();
    return result;
  }) };
}

/** Two independent pools on one schema, a third for observation, and a ready candidate. */
async function setup(t, { gaps = false, access = false, canary = true, client } = {}) {
  const f = await sandbox(t);
  const first = await f.store(true, client?.(f));
  const second = await f.store(false);
  const observer = f.client();
  const config = collections();
  const { core } = config;
  const run = await publishIntake(first, { public: "visible intake control", sealed: canary, restricted: canary,
    ...(gaps ? { publicGaps: 1, sealedGaps: 2 } : {}) });
  const linked = { collection: core, run, policy: policy({ collection: core }), candidate: candidate({ collection: core, run }) };
  const api = services(first, config);
  succeeded(await call(api, "publishPolicy", core.decide, { operationRef: "policy", record: linked.policy }));
  succeeded(await call(api, "submit", core.submit, { operationRef: "submit", record: linked.candidate }));
  if (access) {
    linked.determination = determination({ collection: core, run });
    succeeded(await call(api, "determine", core.determine, { operationRef: "allow", record: linked.determination }));
  }
  return { f, first, second, observer, config, core, run, linked, api,
    tables: () => tables(observer, f.schema) };
}

/**
 * Run a on the first client up to its commit, start b on the second, wait until
 * the server itself reports b queued for a's writer lock, then let a commit.
 */
async function contend(s, a, b) {
  const staged = s.f.gate("first writer staged its effects"), release = s.f.gate("release first writer");
  const publicBefore = await searchAdmission(s.second, { asOf: AT, limit: 100 });
  const before = await s.tables();
  const holding = s.f.track(call(services(holdCommit(s.first, staged, release), s.config), ...a));
  await Promise.race([staged.wait(), holding.then(result =>
    assert.fail("First writer finished before its commit boundary: " + JSON.stringify(result)))]);
  const waiting = s.f.track(call(services(s.second, s.config), ...b));
  await waitForWriterLock(s.observer, s.f.schema);
  // Neither the public view nor any table shows uncommitted effects.
  assert.deepEqual(await searchAdmission(s.second, { asOf: AT, limit: 100 }), publicBefore);
  assert.deepEqual(await s.tables(), before);
  release.release();
  const results = await bounded(Promise.all([holding, waiting]), "both writer results", 15_000);
  return { before, results };
}

for (const outcome of ["declined", "core"]) {
  test(`real PostgreSQL: two clients decide one candidate under different decision IDs; ${outcome} commits, the waiter conflicts`,
    options, async t => {
      const s = await setup(t, { access: outcome === "core" });
      const { core } = s;
      const winner = decisionSet(outcome, s.linked);
      const loser = decisionSet("deferred", { ...s.linked, serial: 2 });
      const a = { operationRef: "race-winner", record: winner.decision };
      const b = { operationRef: "race-loser", record: loser.decision };
      assert.notEqual(a.record.decisionId, b.record.decisionId);
      assert.deepEqual(a.record.candidate, b.record.candidate);
      const { before, results: [won, lost] } = await contend(s, ["decide", core.decide, a], ["decide", core.decide, b]);
      succeeded(won);
      assert.equal(won.replayed, false);
      conflicted(lost);
      const pins = rows => rows.map(row => row.revisionId).sort();
      assert.deepEqual(pins(won.receipt.revisions), pins(winner.records));

      const after = await s.tables();
      assert.deepEqual(added(before, after), {
        tessera_revisions: winner.records.length, tessera_operations: 1, tessera_events: winner.records.length,
        tessera_intake_claims: 1, tessera_admission_evidence: 1,
      });
      const text = JSON.stringify(after);
      assert.ok(text.includes(a.operationRef) && text.includes(a.record.decisionId));
      for (const trace of [b.operationRef, b.record.decisionId, b.record.revisionId]) {
        assert.ok(!text.includes(trace), "The losing decision left " + trace);
      }
      const other = services(s.second, s.config);
      assert.deepEqual(await other.status(b.operationRef), { status: "unknown" });
      assert.deepEqual(await other.status(a.operationRef), { status: "succeeded", receipt: won.receipt });

      // The loser stays a loser and the winner replays, each through the other pool.
      conflicted(await call(s.api, "decide", core.decide, b));
      const replay = succeeded(await call(other, "decide", core.decide, a));
      assert.equal(replay.replayed, true);
      assert.deepEqual(replay.receipt, won.receipt);
      assert.deepEqual(await s.tables(), after);
    });
}

test("real PostgreSQL: the same decision request sent by two clients commits once and replays to the waiter", options, async t => {
  const s = await setup(t);
  const { core } = s;
  const request = { operationRef: "double-send", record: decisionSet("declined", s.linked).decision };
  const { before, results: [original, replay] } = await contend(s, ["decide", core.decide, request], ["decide", core.decide, request]);
  assert.equal(succeeded(original).replayed, false);
  assert.equal(succeeded(replay).replayed, true);
  assert.deepEqual(replay.receipt, original.receipt);
  const after = await s.tables();
  assert.deepEqual(added(before, after), { tessera_revisions: 1, tessera_operations: 1, tessera_events: 1,
    tessera_intake_claims: 1, tessera_admission_evidence: 1 });
  const changed = { ...request, record: { ...request.record, rationale: "A different rationale." } };
  conflicted(await call(services(s.second, s.config), "decide", core.decide, changed), "operation-ref-reused");
  assert.deepEqual(await s.tables(), after);
});

for (const result of ["denied", "restricted"]) {
  test(`real PostgreSQL: a Core decision waiting behind a ${result} determination cannot use the older allowance`, options, async t => {
    const s = await setup(t, { access: true });
    const { core, linked } = s;
    const changed = determination({ collection: core, run: s.run, serial: 2, previous: linked.determination, result });
    const plan = decisionSet("core", linked);
    const { before, results: [access, decision] } = await contend(s,
      ["determine", core.determine, { operationRef: "change-access", record: changed }],
      ["decide", core.decide, { operationRef: "late-core", record: plan.decision }]);
    succeeded(access);
    conflicted(decision);
    const after = await s.tables();
    assert.deepEqual(added(before, after), { tessera_revisions: 1, tessera_operations: 1, tessera_events: 1,
      tessera_intake_claims: 1, tessera_admission_evidence: 0 });
    assert.ok(!JSON.stringify(after).includes("late-core"));
    assert.equal(await getArchiveRecord(s.second, plan.archives[0].archiveRecordId, { asOf: AT }), null);
  });
}

test("real PostgreSQL: a connection lost after the server COMMIT never reports a refused decision and replays", options, async t => {
  let drop = false, dropped = 0;
  const s = await setup(t, { client(f) {
    const client = f.client();
    // The server has committed; only the driver's reply is replaced.
    return { ...client, async transaction(fn) {
      const armed = drop;
      drop = false;
      const result = await client.transaction(fn);
      if (!armed) return result;
      dropped++;
      throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "08006" });
    } };
  } });
  const { core } = s;
  const request = { operationRef: "lost-reply", record: decisionSet("declined", s.linked).decision };
  const before = await s.tables();
  drop = true;
  const result = await call(s.api, "decide", core.decide, request);
  assert.equal(dropped, 1);
  const durable = await s.tables();
  assert.deepEqual(added(before, durable), { tessera_revisions: 1, tessera_operations: 1, tessera_events: 1,
    tessera_intake_claims: 1, tessera_admission_evidence: 1 });
  const other = services(s.second, s.config);
  const replay = succeeded(await call(other, "decide", core.decide, request));
  assert.equal(replay.replayed, true);
  assert.deepEqual(await other.status(request.operationRef), { status: "succeeded", receipt: replay.receipt });
  assert.deepEqual(await s.tables(), durable);
  // Either the store recovered the receipt itself or the caller is told to ask again.
  if (result.status === "succeeded") assert.deepEqual(result.receipt, replay.receipt);
  else assert.equal(result.error.code, "unavailable", JSON.stringify(result));
});

test("real PostgreSQL: private evidence needs its own applied migration and refuses a changed one", options, async t => {
  const s = await setup(t, { gaps: true });
  const { core } = s;
  const pins = s.run.parts.map(p => ({ manifestId: p.manifestId, manifestRevisionId: p.revisionId }));
  const coverage = store => store.transact(tx => inspectPrivateAdmissionCoverage(tx, s.run.operationRef, pins));
  // The released seals are readable before any admission table exists, and reading makes none.
  assert.equal((await coverage(s.second)).evidenceStatus, "verified");
  const before = await s.tables();
  assert.deepEqual(Object.keys(before).filter(name => name.startsWith("tessera_admission")), []);
  const request = { operationRef: "first-evidence", record: decisionSet("declined", s.linked).decision };
  const refused = await call(services(s.second, s.config), "decide", core.decide, request);
  assert.equal(refused.error?.code, "integrity", JSON.stringify(refused));
  assert.deepEqual(await s.tables(), before);
  succeeded(await call(s.api, "decide", core.decide, request));
  const evidence = await s.second.transact(tx => privateAdmissionEvidence(tx, request.record.revisionId));
  assert.deepEqual(evidence.findings, await s.run.readWithheld());
  assert.equal(evidence.findings.filter(f => f.concern === "incomplete-coverage").length, 2);
  await s.observer.query("UPDATE tessera_admission_private_migrations SET sha256 = 'changed'");
  const reopened = await s.f.store();
  await assert.rejects(reopened.transact(tx => privateAdmissionEvidence(tx, request.record.revisionId)), { code: "integrity" });
});

// Inspect runs as a separate process on its own connection, in a session the server keeps read-only.
function inspect(schema, args) {
  const url = new URL(process.env.TESSERA_PG_URL);
  url.searchParams.set("options", `-c search_path=${schema} -c default_transaction_read_only=on`);
  const result = spawnSync(process.execPath, [CLI, "--postgres", ...args, "--json"], {
    env: { ...process.env, TESSERA_PG_URL: url.href }, encoding: "utf8", timeout: 15_000,
  });
  assert.equal(result.status, 0, `inspect exited ${result.status}`);
  assert.equal(result.stderr, "");
  return result.stdout;
}

for (const outcome of ["declined", "both"]) {
  test(`real PostgreSQL: a ${outcome} history restores into an isolated PostgreSQL store without sealed evidence`, options, async t => {
    const s = await setup(t, { gaps: true, access: true, canary: "SEALED_LIVE_CANARY" });
    const { core, run, linked } = s;
    const plan = decisionSet(outcome, linked);
    const withheldGaps = (await run.readWithheld()).filter(f => f.concern === "incomplete-coverage");
    assert.equal(withheldGaps.length, 2);
    const privateIncompleteCoverage = outcome === "declined" ? [] : withheldGaps.map((f, i) => ({
      findingId: f.findingId, findingRevisionId: f.findingRevisionId, clauseKey: "limited", coverage: "incomplete",
      statement: "SEALED_JUSTIFICATION_CANARY " + i,
    }));
    const decided = succeeded(await call(s.api, "decide", core.decide,
      { operationRef: "decide", record: plan.decision, privateIncompleteCoverage }));
    const changed = determination({ collection: core, run, serial: 2, previous: linked.determination, result: "denied" });
    succeeded(await call(s.api, "determine", core.determine, { operationRef: "deny", record: changed }));
    succeeded(await call(s.api, "reassess", core.submit,
      { operationRef: "reassess", record: reassessment({ ...linked, serial: 3, decision: plan.decision }) }));

    const actor = { id: "archivist" };
    const grant = { id: "archivist-grant", actorId: actor.id, recordTypes: "*", actions: ["archive.export", "archive.import"] };
    const archivist = store => createArchiveService({ store, clock,
      authorizer: createAuthorizer([...s.config.grants, grant], s.config.admission) });
    const exported = succeeded(await archivist(s.first).exportArchive(actor, grant));
    const target = await sandbox(t);
    assert.notEqual(target.schema, s.f.schema);
    const restored = await target.store();
    const imported = succeeded(await archivist(restored).importArchive(actor, grant, exported.archive));
    // Read back through a new pool, so nothing can come from the importing store's memory.
    const reader = await target.store(false);
    assert.deepEqual(succeeded(await archivist(reader).exportArchive(actor, grant)).archive, exported.archive);

    const views = [];
    for (const store of [s.second, reader]) {
      const page = await searchAdmission(store, { asOf: AT, limit: 100 });
      assert.equal(page.nextCursor, null);
      views.push({ page, records: await Promise.all(plan.archives.map(record =>
        getArchiveRecord(store, record.archiveRecordId, { asOf: AT }))) });
    }
    // updatedAt is when each store built its own index; everything else must be the same.
    const portable = view => ({ ...view, records: view.records.map(record => {
      const { updatedAt, ...freshness } = record.freshness;
      assert.ok(updatedAt);
      return { ...record, freshness };
    }) });
    assert.deepEqual(portable(views[1]), portable(views[0]));
    const { page: { items }, records } = views[1];
    const shown = [run.disposition, linked.policy, linked.candidate, linked.determination, changed, ...plan.records];
    for (const record of shown) assert.ok(items.some(item => item.revisionId === record.revisionId), record.recordType);
    assert.equal(items.find(item => item.revisionId === plan.decision.revisionId).outcome, outcome);
    assert.deepEqual(items.filter(item => item.recordType === "access-determination").map(item => item.current), [false, true]);
    const denied = { determinationId: changed.determinationId, revisionId: changed.revisionId, result: "denied" };
    for (const view of records.filter(view => view.archiveClass === "core")) {
      assert.deepEqual(view.latestAccess, denied);
      assert.deepEqual(view.historicalAccessPin, { determinationRevisionId: linked.determination.revisionId });
    }
    assert.equal(records.length, plan.archives.length);

    const listings = [];
    for (const schema of [s.f.schema, target.schema]) {
      listings.push([["--admission", "--limit", "100"], ["--subject", plan.decision.decisionId],
        ["--subject", run.intake.intakeId, "--history"], ["--type", "finding", "--limit", "100"],
        ...plan.archives.map(record => ["--archive-record", record.archiveRecordId])].map(args => inspect(schema, args)));
    }
    assert.ok(listings.every(outputs => outputs[0].includes(plan.decision.revisionId)));
    assert.ok(listings.every(outputs => outputs[3].includes("visible intake control")));

    // Positive control first: the source database does hold what must not leave it.
    const sealed = [...run.findings.sealed, ...run.findings.restricted];
    const secrets = ["SEALED_LIVE_CANARY", ...sealed.flatMap(f => [f.findingId, f.revisionId])];
    if (outcome !== "declined") secrets.push("SEALED_JUSTIFICATION_CANARY");
    const source = JSON.stringify(await s.tables());
    for (const secret of secrets) assert.ok(source.includes(secret), "Seed is missing from the source database");
    const copy = await tables(target.client(), target.schema);
    const output = JSON.stringify([decided, exported, imported, readArchive(exported.archive), views, listings, copy]);
    assert.ok(output.includes("visible intake control"));
    for (const secret of secrets) assert.ok(!output.includes(secret), "Sealed evidence reached public output");

    const pins = run.parts.map(p => ({ manifestId: p.manifestId, manifestRevisionId: p.revisionId }));
    const coverage = store => store.transact(tx => inspectPrivateAdmissionCoverage(tx, run.operationRef, pins));
    assert.equal((await coverage(s.first)).evidenceStatus, "verified");
    const unknown = await coverage(restored);
    assert.equal(unknown.evidenceStatus, "unknown");
    assert.equal(unknown.incompleteCoverage, true);
    assert.equal(await restored.transact(tx => privateAdmissionEvidence(tx, plan.decision.revisionId)), null);

    // Even with a current allowance, Core cannot treat the unknown evidence as complete.
    const api = services(restored, s.config);
    const again = { collection: core, run, serial: 4, policy: linked.policy };
    const allowed = determination({ ...again, previous: changed });
    const next = candidate(again);
    succeeded(await call(api, "determine", core.determine, { operationRef: "allow-again", record: allowed }));
    succeeded(await call(api, "submit", core.submit, { operationRef: "submit-again", record: next }));
    const settled = await restored.read(r => r.counts());
    const proposed = decisionSet("core", { ...again, candidate: next, determination: allowed }).decision;
    const refused = await call(api, "decide", core.decide, { operationRef: "core-on-unknown", record: proposed });
    assert.ok(["incomplete", "invalid-record"].includes(refused.error?.code), JSON.stringify(refused));
    assert.deepEqual(await restored.read(r => r.counts()), settled);
    assert.equal(canonicalDigest(await restored.read(async r => (await r.revision(run.disposition.revisionId)).record)),
      canonicalDigest(run.disposition));
  });
}
