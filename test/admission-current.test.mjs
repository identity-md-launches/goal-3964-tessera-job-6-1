import assert from "node:assert/strict";
import test from "node:test";
import { readAdmissionCurrent } from "../dist/admission/current.js";
import {
  admissionPreviousRevisionOf, admissionSubjectIdOf, appendAdmissionRecords,
} from "../dist/persistence/admission-store.js";
import { canonicalDigest } from "../dist/persistence/jcs.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { openPostgresStore } from "../dist/persistence/postgres/index.js";
import { openPglite } from "./support/persistence/pglite.mjs";

const id = (kind, n) => `urn:tessera:${kind}:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rev = n => id("revision", n);
const collection = id("collection", 1);
const other = id("collection", 2);
const now = "2026-03-01T10:00:00.000Z";
const earlier = "2025-03-01T10:00:00.000Z";
const envelope = (recordType, n) => ({ schemaVersion: "1", recordType, revisionId: rev(n), collectionId: collection });
const disclosure = { classification: "public" };
const authority = action => ({ actorId: "curator", capabilityId: "grant", action, basis: "Collection charter." });
const stale = { code: "stale-revision", status: "conflict" };
const integrity = { code: "integrity" };

const manifest = n => ({ manifestId: id("manifest", n), manifestRevisionId: rev(1000 + n) });
const scope = {
  kind: "entries", description: "Selected files.", manifests: [
    { ...manifest(1), entryKeys: ["file-1", "file-2"] }, { ...manifest(2), entryKeys: ["file-3"] },
  ],
};
const reordered = {
  ...scope, description: "Same members.", manifests: [scope.manifests[1],
    { ...manifest(1), entryKeys: ["file-2", "file-1"] }],
};
const complete = {
  kind: "complete-intake", description: "Full package.", manifest: manifest(1), partCount: 2,
  intake: { intakeId: id("intake", 1), intakeRevisionId: rev(2000) }, partsDigest: "a".repeat(64), entryCount: 3,
};
const determination = (n, result, changes = {}) => ({
  ...envelope("access-determination", n), determinationId: id("access-determination", n),
  scope, action: "public-download", authority: authority("access.determine"), result,
  basis: { grounds: ["rights"], statement: "Publisher response.", evidence: [{ kind: "evidence", evidenceId: id("evidence", n) }] },
  conditions: result === "restricted" ? ["Under embargo."] : [], findings: [],
  uncertainty: result === "unknown" ? ["Terms not available."] : [],
  notDetermined: ["redistribution", "mirroring", "modification", "execution"], determinedAt: now, disclosure, ...changes,
});
const accessPin = n => ({ determinationId: id("access-determination", n), determinationRevisionId: rev(n) });

function pages(records) {
  const rows = records.map((record, i) => ({
    sequence: i + 1, subjectId: admissionSubjectIdOf(record), recordType: record.recordType,
    revisionId: record.revisionId, previousRevisionId: admissionPreviousRevisionOf(record),
    sha256: canonicalDigest(record), operationRef: "op-" + i, record,
  }));
  let offset = 0;
  return {
    async listRevisions(after, limit) {
      assert.equal(after, offset, "one forward scan");
      assert.ok(limit > 0 && limit <= 64);
      const page = rows.slice(after, after + Math.min(limit, 2)); // deliberately short
      offset += page.length;
      return page;
    },
  };
}

for (const result of ["denied", "restricted", "unknown"]) {
  test(`backdated ${result} replaces allowed only for the same scope and collection`, async () => {
    const historical = Object.freeze({ ...accessPin(1), result: "allowed" });
    const first = determination(1, "allowed");
    const last = determination(2, result, { determinedAt: earlier, scope: reordered,
      previousDetermination: { ...accessPin(1), reason: "Terms changed." } });
    const subset = { ...scope, manifests: [scope.manifests[0]] };
    const view = await readAdmissionCurrent(pages([
      first, last, determination(3, "allowed", { scope: subset }),
      determination(4, "allowed", { collectionId: other }), determination(5, "allowed", { scope: complete }),
    ]));
    assert.deepEqual(view.latestAccess(collection, scope), last);
    assert.deepEqual(view.latestAccess(collection, reordered), last);
    assert.equal(view.latestAccess(collection, subset).revisionId, rev(3));
    assert.equal(view.latestAccess(other, scope).revisionId, rev(4));
    assert.equal(view.latestAccess(collection, complete).revisionId, rev(5));
    assert.equal(view.latestAccess(collection, { ...complete, entryCount: 4 }), null);
    assert.equal(view.latestAccess(collection, { ...scope, manifests: [
      { ...scope.manifests[0], manifestRevisionId: rev(888) }, scope.manifests[1],
    ] }), null);
    assert.throws(() => view.requireAllowedAccess(collection, scope, historical), stale);
    assert.throws(() => view.requireAllowedAccess(collection, scope, accessPin(2)), { code: "invalid-record" });
    assert.throws(() => view.checkPreviousDetermination(collection, scope), stale);
    assert.throws(() => view.checkPreviousDetermination(collection, scope, accessPin(4)), stale);
    assert.equal(view.checkPreviousDetermination(collection, scope, accessPin(2)), last);
    assert.deepEqual(historical, { ...accessPin(1), result: "allowed" });
    assert.equal(first.result, "allowed");
  });
}

test("unlinked determinations still follow sequence, explicit broken links fail closed", async () => {
  const first = determination(1, "allowed");
  const second = determination(2, "denied");
  const third = determination(3, "allowed");
  const view = await readAdmissionCurrent(pages([first, second, third]));
  assert.equal(view.requireAllowedAccess(collection, reordered, accessPin(3)), third);
  assert.throws(() => view.requireAllowedAccess(collection, scope, accessPin(1)), stale);
  const broken = { ...third, previousDetermination: { ...accessPin(1), reason: "Out of date." } };
  await assert.rejects(readAdmissionCurrent(pages([first, second, broken])), integrity);
  await assert.rejects(readAdmissionCurrent(pages([{ ...first, collectionId: other }, broken])), integrity);
  await assert.rejects(readAdmissionCurrent(pages([{ ...first, scope: complete }, broken])), integrity);
});

const policy = (n, changes = {}) => ({
  ...envelope("admission-policy", n), policyId: id("admission-policy", n), policyVersion: "version-" + n,
  title: "Collection policy", archiveClasses: ["core"], effectiveFrom: now,
  clauses: [{ clauseKey: "core.history", kind: "criterion", statement: "Assess significance." }],
  publishedBy: { actorId: "publisher", basis: "Charter." }, ...changes,
});
const use = p => ({ policyId: p.policyId, policyRevisionId: p.revisionId, policyVersion: p.policyVersion,
  clauseKeys: ["core.history"] });
const candidateId = id("archive-candidate", 1);
const candidate = {
  ...envelope("archive-candidate", 10), candidateId, proposedClasses: ["core"],
  subject: { kind: "unresolved", description: "Unknown release." }, proposedScope: "Whole release.",
  submittedBy: authority("admission.submit"), evidence: [], openQuestions: [], submittedAt: now, disclosure,
};
const pin = n => ({ candidateId, candidateRevisionId: rev(n) });
const decisionPin = n => ({ decisionId: id("admission-decision", n), decisionRevisionId: rev(n) });
const decision = (n, changes = {}) => ({
  ...envelope("admission-decision", n), decisionId: decisionPin(n).decisionId, candidate: pin(10),
  disposition: { outcome: "declined", considered: ["core"], reconsideration: "permitted" },
  scope: "Whole release.", authority: authority("admission.decide"), policy: use(policy(1)),
  rationale: "No evidence of significance.", evidence: [{ kind: "evidence", evidenceId: id("evidence", n) }], findings: [], uncertainty: [],
  conflicts: [], assessments: [], reviews: [], recusals: [], conditions: [], decidedAt: now, disclosure, ...changes,
});

test("effective policy follows ledger order across IDs and scheduled revisions", async () => {
  const next = policy(2, { effectiveFrom: earlier });
  const future = "2027-01-01T00:00:00.000Z";
  const scheduled = policy(3, { policyId: next.policyId, previousRevisionId: rev(2),
    revisionReason: "New criteria.", effectiveFrom: future });
  const records = [policy(1), next, scheduled, policy(4, { collectionId: other })];
  const view = await readAdmissionCurrent(pages(records), now);
  assert.equal(view.requirePolicy(collection, use(next)), next);
  assert.equal(view.currentPolicy(other), records[3]);
  assert.throws(() => view.requirePolicy(collection, use(records[0])), stale);
  assert.throws(() => view.requirePolicy(collection, use(records[3])), stale);
  assert.throws(() => view.requirePolicy(collection, { ...use(next), policyVersion: "old" }), stale);
  assert.throws(() => view.requirePolicy(collection, { ...use(next), clauseKeys: ["absent"] }), { code: "invalid-record" });
  assert.equal((await readAdmissionCurrent(pages(records), future)).currentPolicy(collection), scheduled);
  assert.equal((await readAdmissionCurrent(pages([policy(4)]), earlier)).currentPolicy(collection), null);
});

for (const [name, open] of [
  ["memory", createMemoryStore],
  ["PGlite", async () => openPostgresStore({ client: await openPglite(), ownsClient: true })],
]) test(name + " decision chain spans candidate heads and distinct decision IDs in a writer transaction", async t => {
  const store = await open();
  t.after(() => store.close());
  const revised = { ...candidate, revisionId: rev(12), previousRevisionId: rev(10), revisionReason: "New files." };
  const prior = { ...decisionPin(11), relation: "reconsiders", reason: "New files." };
  const reconsidered = decision(13, { prior, decidedAt: earlier, candidate: pin(12) });
  await store.transact(async tx => {
    await appendAdmissionRecords(tx, "initial", [policy(1), candidate, decision(11)]);
    await appendAdmissionRecords(tx, "update", [revised]);
    const view = await readAdmissionCurrent(tx, now);
    assert.deepEqual(view.requireCandidate(collection, pin(12)), revised);
    assert.throws(() => view.requireCandidate(collection, pin(10)), stale);
    assert.throws(() => view.requireCandidate(other, pin(12)), stale);
    assert.equal(view.latestDecision(other, candidateId), null);
    assert.equal(view.latestDecision(collection, id("archive-candidate", 2)), null);
    assert.throws(() => view.checkPriorDecision(collection, candidateId), stale);
    assert.throws(() => view.checkPriorDecision(other, candidateId, prior), stale);
    assert.deepEqual(view.checkPriorDecision(collection, candidateId, prior).candidate, pin(10));
    await appendAdmissionRecords(tx, "reconsider", [reconsidered]);
  });
  const view = await store.read(reader => readAdmissionCurrent(reader, now));
  assert.deepEqual(view.latestDecision(collection, candidateId), reconsidered);
  assert.throws(() => view.checkPriorDecision(collection, candidateId, prior), stale);
  assert.throws(() => view.checkPriorDecision(collection, candidateId, { ...decisionPin(13), decisionRevisionId: rev(11) }), stale);
  assert.deepEqual(view.checkPriorDecision(collection, candidateId, decisionPin(13)), reconsidered);
});

test("missing candidate or a broken decision chain cannot supply current state", async () => {
  await assert.rejects(readAdmissionCurrent(pages([policy(1), decision(11)])), integrity);
  await assert.rejects(readAdmissionCurrent(pages([policy(1), candidate, decision(11, { candidate: pin(9) })])), integrity);
  const prior = { ...decisionPin(20), relation: "reconsiders", reason: "New evidence." };
  await assert.rejects(readAdmissionCurrent(pages([policy(1), candidate, decision(11), decision(12, { prior })])), integrity);
});

test("truncated pages, gaps and altered content cannot hide a restriction", async () => {
  const first = determination(1, "allowed");
  const second = determination(2, "denied");
  await assert.rejects(readAdmissionCurrent({
    ...pages([first]), counts: async () => ({ revisions: 2 }),
  }), integrity);
  const rows = await pages([first, second]).listRevisions(0, 2);
  await assert.rejects(readAdmissionCurrent({
    async listRevisions() { return [rows[0], { ...rows[1], sequence: 3 }]; },
  }), integrity);
  await assert.rejects(readAdmissionCurrent({
    async listRevisions() { return [rows[0], { ...rows[1], record: { ...second, result: "allowed" } }]; },
  }), integrity);
});
