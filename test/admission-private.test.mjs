// Private admission evidence (src/persistence/admission-private.ts): seals made by a real
// intake publication, on the memory store and on the PostgreSQL adapter over PGlite.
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
  inspectPrivateAdmissionFindings, privateAdmissionEvidence, recordPrivateAdmissionEvidence,
} from "../dist/persistence/admission-private.js";
import { appendAdmissionRecords } from "../dist/persistence/admission-store.js";
import { createArchiveService } from "../dist/persistence/export.js";
import { claimIntake, consumeDueIntakeFindings, sealIntakeFinding } from "../dist/persistence/intake-state.js";
import { canonicalDigest, canonicalize } from "../dist/persistence/jcs.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { openPostgresStore } from "../dist/persistence/postgres/index.js";
import { applyPrivateSchema, PRIVATE_MIGRATIONS } from "../dist/persistence/postgres/migrations.js";
import { dump } from "./support/persistence/conformance.mjs";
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
  clauses: [{ clauseKey: "core.significance", kind: "criterion", statement: "Documents a stage of model evolution." }],
  publishedBy: { actorId: "governance-1", basis: "Charter, section 1." }, effectiveFrom: AT,
};
const candidate = (intake) => ({
  ...base, recordType: "archive-candidate", candidateId: candidatePin.candidateId, revisionId: rev(1), proposedClasses: ["core"],
  subject: { kind: "unresolved", description: "Upload of unknown lineage." }, proposedScope: "All uploaded files.",
  submittedBy: authority("admission.submit", "submitter-1"), evidence: [], openQuestions: ["Who published it?"], submittedAt: AT,
  ...(intake ? { intake } : {}),
});
const deferred = (n = 10) => ({
  ...base, recordType: "admission-decision", decisionId: id("admission-decision", n), revisionId: rev(n), candidate: candidatePin,
  disposition: { outcome: "deferred", considered: ["core"], state: "open", openConditions: ["An access determination."] },
  scope: "The release as uploaded.", authority: authority("admission.decide", "curator-1"),
  policy: { policyId: policy.policyId, policyRevisionId: policy.revisionId, policyVersion: policy.policyVersion,
    clauseKeys: ["core.significance"] },
  rationale: "Access is not settled.", evidence: [{ kind: "evidence", evidenceId: id("evidence", 1) }], findings: [], uncertainty: [],
  conflicts: [], assessments: [], reviews: [], recusals: [], conditions: [], decidedAt: AT,
});

const actor = { id: "inspector" };
const grant = { id: "inspect", actorId: actor.id, recordTypes: "*", actions: ["intake.run", "intake.release", "archive.export"] };
const authorizer = publicApi.createAuthorizer([grant]);
const hidden = [
  // Scanner kinds as the real inspectors name them: no "security" keyword.
  { path: "a.pkl", findings: [{ kind: "pickle-import", detail: `${CANARY} os.system` }], incomplete: false },
  { path: "b.pkl", findings: [{ kind: "pickle-incomplete", detail: `${CANARY} \u0000 "quoted"` }], incomplete: true },
];

/** Publishes one intake through the real service. */
async function intake(store, operationRef, { scans = hidden, embargo = { sealId: "seal-set", releaseAt: DUE } } = {}) {
  const request = { path: "inputs", scannerVersion: "scanner-1", policyDigest: canonicalDigest("policy"), ...(embargo ? { embargo } : {}) };
  const requestDigest = intakeRequestDigest(canonicalIntakeRequest("intake.run", { actorId: actor.id, capabilityId: grant.id }, request));
  const { lease } = await store.transact(async tx => {
    await claimIntake(tx, { operationRef, requestDigest, at: AT });
    return claimIntake.lease.acquire(tx, { operationRef, requestDigest, at: AT, owner: "worker" });
  });
  const projection = projectIntake({ ...request, operationRef, timestamp: AT, outcome: "observed",
    files: scans.map((scan, i) => ({ size: i + 1, sha256: canonicalDigest(i), ...scan })),
    ...(embargo ? { embargoUntil: embargo.releaseAt } : {}) });
  const result = await createIntakePublication({ store, authorizer, clock: () => AT })
    .publish(actor, grant, { ...request, operationRef, projection, owner: "worker", fence: lease.fence });
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  const [, manifest, disposition, ...published] = projection.publicRecords;
  return {
    operationRef, pins: [{ manifestId: manifest.manifestId, manifestRevisionId: manifest.revisionId }],
    pin: { intakeId: disposition.intakeId, intakeRevisionId: disposition.revisionId },
    sealed: projection.sealed.map(s => s.payload), published,
  };
}
const byId = (a, b) => a.findingId < b.findingId ? -1 : 1;
const citation = (concern, incomplete) => ({ findingId, revisionId, manifest }) =>
  ({ findingId, findingRevisionId: revisionId, ...manifest, concern, incomplete });
const inspect = (store, run, pins = run.pins) => store.transact(tx => inspectPrivateAdmissionFindings(tx, run.operationRef, pins));
const evidenceOf = (store, n = 10) => store.transact(tx => privateAdmissionEvidence(tx, rev(n)));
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
const decide = (store, run, n = 10, then = async () => {}) => store.transact(async tx => {
  const rows = await appendAdmissionRecords(tx, `decide-${n}`, [deferred(n)]);
  const result = await recordPrivateAdmissionEvidence(tx, rev(n), run.operationRef, run.pins);
  await receipt(tx, rows);
  await then(tx);
  return result;
});
const prepare = (store, pin) => store.transact(async tx =>
  receipt(tx, await appendAdmissionRecords(tx, "prepare", [policy, candidate(pin)])));

/** Everything a reader without private access can obtain. */
async function publicView(store) {
  const all = await store.read(async reader => {
    const view = await dump(reader);
    const searches = [];
    for (const revision of await reader.listRevisions(0, 1000)) {
      for (const query of [{ kind: "head", id: revision.subjectId }, { kind: "revision", id: revision.revisionId },
        { kind: "inbound", targetKind: "subject", id: revision.subjectId }]) searches.push(await reader.discover(query));
    }
    return { view, searches };
  });
  return JSON.stringify(all);
}

function suite(name, open) {
  const it = (title, body) => test(`${name}: ${title}`, async t => {
    const opened = await open(t);
    await body(opened.store, opened, t);
  });

  it("facts are derived from held seals, and every observation counts whatever its kind", async store => {
    const run = await intake(store, "intake-1");
    const other = await intake(store, "intake-10", { scans: [hidden[0]], embargo: { sealId: "other-set", releaseAt: DUE } });
    const [first, second] = run.sealed;
    assert.equal(run.sealed.length, 3);
    assert.deepEqual(await inspect(store, run),
      { incompleteCoverage: true, withheldSecurityFindingIds: [first.findingId, second.findingId].sort() });
    // "intake-1" is a prefix of "intake-10" and neither sees the other.
    assert.deepEqual(await inspect(store, other),
      { incompleteCoverage: false, withheldSecurityFindingIds: [other.sealed[0].findingId] });
    await assert.rejects(inspect(store, run, other.pins), { code: "integrity" });
    for (const pins of [[], null, [...run.pins, ...run.pins], [{}]]) {
      await assert.rejects(inspect(store, run, pins), { code: "invalid-request" });
    }
    assert.deepEqual(await inspect(store, await intake(store, "open", { embargo: null })),
      { incompleteCoverage: true, withheldSecurityFindingIds: [] });
  });

  it("a sealed payload that cannot be cited stops the gate instead of being left out", async store => {
    const run = await intake(store, "intake-1");
    await store.transact(tx => sealIntakeFinding(tx, { sealId: "opaque", operationRef: "loose", payload: { note: CANARY },
      sealedAt: AT, releaseAt: DUE }));
    await assert.rejects(inspect(store, { ...run, operationRef: "loose" }), error => {
      assert.equal(error.code, "integrity");
      assert.ok(!`${error.message}${JSON.stringify(error)}`.includes(CANARY));
      return true;
    });
    // Released without a public record, it is no longer held here.
    await store.transact(tx => consumeDueIntakeFindings(tx, { now: DUE, sealId: "opaque" }));
    assert.deepEqual((await inspect(store, { ...run, operationRef: "loose" })).withheldSecurityFindingIds, []);
  });

  it("release moves a Finding from private to public citation and the past decision keeps its own", async store => {
    const run = await intake(store, "intake-1");
    await prepare(store, run.pin);
    await decide(store, run);
    const expected = [
      citation("security", false)(run.sealed[0]), citation("security", true)(run.sealed[1]),
      citation("incomplete-coverage", true)(run.sealed[2]),
    ].sort(byId);
    const stored = { decisionId: id("admission-decision", 10), decisionRevisionId: rev(10), intakeOperationRef: "intake-1", findings: expected };
    assert.deepEqual(await evidenceOf(store), stored);
    const release = createIntakeRelease({ store, authorizer, clock: () => DUE });
    for (let i = 0; i < 3; i++) assert.equal((await release.release(actor, grant, { operationRef: `release-${i}` })).status, "succeeded");
    // Coverage now comes from the Findings the release operations published.
    assert.deepEqual(await inspect(store, run), { incompleteCoverage: true, withheldSecurityFindingIds: [] });
    assert.deepEqual(await evidenceOf(store), stored);
    await decide(store, run, 11);
    assert.deepEqual((await evidenceOf(store, 11)).findings, []);
    // The consumed payload is gone: a replay neither restores nor re-hides it.
    assert.deepEqual(await store.transact(tx => consumeDueIntakeFindings(tx, { now: DUE })), []);
    const facts = await store.transact(async tx => ({
      verified: await readAdmissionIntake(tx, run.pin.intakeRevisionId), privateFacts: await inspectPrivateAdmissionFindings(tx, "intake-1", run.pins),
    }));
    // A released Finding can be cited publicly.
    const decision = { ...deferred(12), findings: [{ findingId: run.sealed[0].findingId, findingRevisionId: run.sealed[0].revisionId,
      concern: "security", treatment: "Weighed." }] };
    assert.deepEqual(checkAdmissionDecision({ decision, policy, candidate: candidate(run.pin), intake: facts.verified,
      privateFacts: facts.privateFacts }), { ok: true });
  });

  it("evidence commits or rolls back with the decision, and a swallowed failure cannot commit", async (store, { evidenceTables }) => {
    const run = await intake(store, "intake-1");
    await prepare(store, run.pin);
    const before = await store.read(dump);
    await assert.rejects(decide(store, run, 10, async () => { throw new Error("boom"); }), /boom/);
    assert.equal(await evidenceOf(store), null);
    if (evidenceTables) assert.deepEqual(await evidenceTables(), []);
    for (const [ref, pins] of [["intake-other", run.pins], ["intake-1", []], ["intake-1", [{ ...run.pins[0], manifestRevisionId: rev(99) }]]]) {
      await assert.rejects(store.transact(async tx => {
        await appendAdmissionRecords(tx, "decide-10", [deferred()]);
        await recordPrivateAdmissionEvidence(tx, rev(10), ref, pins).catch(() => {});
      }), { name: "PersistenceError" });
    }
    assert.deepEqual(await store.read(dump), before);
    // Not awaited: it still finishes, and still decides the transaction.
    await assert.rejects(store.transact(async tx => {
      await appendAdmissionRecords(tx, "decide-10", [deferred()]);
      recordPrivateAdmissionEvidence(tx, rev(10), "intake-other", run.pins).catch(() => {});
    }), { code: "invalid-request" });
    await store.transact(async tx => {
      await appendAdmissionRecords(tx, "decide-10", [deferred()]);
      void recordPrivateAdmissionEvidence(tx, rev(10), "intake-1", run.pins);
      void recordPrivateAdmissionEvidence(tx, rev(10), "intake-1", run.pins);
    });
    assert.equal((await evidenceOf(store)).findings.length, 3);
    if (evidenceTables) assert.deepEqual(await evidenceTables(), ["tessera_admission_evidence", "tessera_admission_private_migrations"]);
  });

  it("only a decision of the same transaction that pins the intake can record evidence", async store => {
    const run = await intake(store, "intake-1");
    await prepare(store);
    const record = (n, ref = "intake-1") => store.transact(tx => recordPrivateAdmissionEvidence(tx, rev(n), ref, run.pins));
    await assert.rejects(record(10), { code: "invalid-request" });
    await assert.rejects(record(3), { code: "invalid-request" });
    await assert.rejects(decide(store, run), { code: "invalid-request" }); // The candidate pins no intake.
    await store.transact(tx => appendAdmissionRecords(tx, "revise", [{ ...candidate(run.pin), revisionId: rev(2),
      previousRevisionId: rev(1), revisionReason: "Named the intake." }]));
    const late = { ...deferred(), candidate: { ...candidatePin, candidateRevisionId: rev(2) } };
    await store.transact(async tx => receipt(tx, await appendAdmissionRecords(tx, "decide-10", [late])));
    await assert.rejects(record(10), { code: "invalid-request" });
    assert.equal(await evidenceOf(store), null);
  });

  it("nothing withheld reaches a snapshot, receipt, error, export, search or the public module", async store => {
    const run = await intake(store, "intake-1");
    await prepare(store, run.pin);
    const facts = await inspect(store, run);
    assert.equal(await decide(store, run), undefined);
    const errors = [];
    const refused = error => { errors.push(`${error.message} ${JSON.stringify(error.details ?? null)}`); return error.code === "invalid-request"; };
    await store.read(async reader => {
      await assert.rejects(inspectPrivateAdmissionFindings(reader, "intake-1", run.pins), refused);
      await assert.rejects(privateAdmissionEvidence(reader, rev(10)), refused);
      await assert.rejects(recordPrivateAdmissionEvidence(reader, rev(10), "intake-1", run.pins), refused);
    }).catch(refused);
    await assert.rejects(inspect(store, run, [{ ...run.pins[0], manifestRevisionId: rev(99) }]),
      error => { errors.push(error.message); return error.code === "integrity"; });
    const exported = await createArchiveService({ store, authorizer, clock: () => AT }).exportArchive(actor, grant);
    const texts = [await publicView(store), JSON.stringify(exported), JSON.stringify(errors)];
    const secrets = [CANARY, "pickle-", "withheld", "seal-set", DUE, "tessera_admission", ...run.sealed.flatMap(f => [f.findingId, f.revisionId])];
    assert.equal(facts.withheldSecurityFindingIds.length, 2);
    for (const text of texts) for (const secret of secrets) assert.ok(!text.includes(secret), `leaked: ${secret}`);
    assert.deepEqual(Object.keys(publicApi).filter(key => /private|withheld|admissionEvidence/i.test(key)), []);
    // The public side is the same as for an intake that withheld nothing.
    const quiet = createMemoryStore();
    const plain = await intake(quiet, "intake-1", { scans: hidden.map(s => ({ ...s, findings: [], incomplete: false })), embargo: null });
    await prepare(quiet, plain.pin);
    await decide(quiet, plain);
    assert.deepEqual(await store.read(r => r.counts()), await quiet.read(r => r.counts()));
    await quiet.close();
  });
}

suite("memory", async t => {
  const store = createMemoryStore();
  t.after(() => store.close());
  return { store };
});

async function pglite(t) {
  const client = await openPglite();
  t.after(() => client.close?.());
  const tables = async pattern => (await client.query(
    "SELECT tablename FROM pg_tables WHERE tablename LIKE $1 ORDER BY tablename", [pattern])).rows.map(r => r.tablename);
  return { client, tables, store: await openPostgresStore({ client }), evidenceTables: () => tables("tessera_admission%") };
}
suite("postgres (PGlite)", pglite);

test("postgres (PGlite): a database with released version 1 seals needs no migration and no backfill", async t => {
  const { client, store, tables } = await pglite(t);
  // Rows exactly as the released code wrote them: four columns, made without this module.
  const { sealed: [{ payload }], publicRecords: [, manifest] } = projectIntake({ path: "inputs", scannerVersion: "scanner-1",
    policyDigest: canonicalDigest("policy"), operationRef: "legacy", timestamp: AT, outcome: "observed", embargoUntil: DUE,
    files: [{ size: 1, sha256: canonicalDigest(1), ...hidden[0] }] });
  const session = { query: async (sql, params = []) => (await client.query(sql, params)).rows };
  await applyPrivateSchema(session);
  const seal = (sealId, operationRef) => {
    const row = { sealId, operationRef, payload, sealedAt: AT, releaseAt: DUE };
    return [sealId, Date.parse(DUE), canonicalDigest({ operationRef, payload, releaseAt: DUE }), canonicalize(row)];
  };
  const insert = row => client.query("INSERT INTO tessera_intake_sealed VALUES ($1, $2, $3, $4)", row);
  await insert(seal("legacy-seal", "legacy"));
  const pins = [payload.manifest];
  assert.equal(manifest.revisionId, pins[0].manifestRevisionId);
  assert.deepEqual(await inspect(store, { operationRef: "legacy", pins }),
    { incompleteCoverage: false, withheldSecurityFindingIds: [payload.findingId] });
  // Reading evidence creates nothing, and intake keeps its one migration and its tables.
  assert.equal(await evidenceOf(store), null);
  assert.deepEqual(PRIVATE_MIGRATIONS.map(m => m.version), [1]);
  assert.deepEqual((await client.query("SELECT version, name FROM tessera_private_migrations")).rows,
    [{ version: 1, name: "intake-private-state" }]);
  assert.deepEqual(await tables("tessera_admission%"), []);
  // A damaged row stops the gate.
  const damaged = seal("damaged-seal", "damaged");
  await insert([...damaged.slice(0, 2), canonicalDigest("other"), damaged[3]]);
  await assert.rejects(inspect(store, { operationRef: "damaged", pins }), { code: "integrity" });
  await store.close();
});

test("postgres (PGlite): without migration rights evidence is refused and the decision with it", async t => {
  const { client, store } = await pglite(t);
  const run = await intake(store, "intake-1");
  await prepare(store, run.pin);
  const fixed = await openPostgresStore({ client, migrate: false });
  const before = await fixed.read(dump);
  assert.equal(await evidenceOf(fixed), null);
  await assert.rejects(decide(fixed, run), { code: "integrity" });
  assert.deepEqual(await fixed.read(dump), before);
  await decide(store, run);
  await decide(fixed, run, 11);
  assert.equal((await evidenceOf(fixed, 11)).findings.length, 3);
  await client.query("UPDATE tessera_admission_private_migrations SET sha256 = 'changed'");
  const reopened = await openPostgresStore({ client });
  await assert.rejects(evidenceOf(reopened), { code: "integrity" });
});
