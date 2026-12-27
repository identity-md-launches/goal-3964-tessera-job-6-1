import assert from "node:assert/strict";
import test from "node:test";
import { readAdmissionIntake } from "../dist/admission/intake.js";
import { canonicalIntakeRequest, intakeRequestDigest } from "../dist/intake/identity.js";
import { projectIntake } from "../dist/intake/projection.js";
import { createIntakePublication } from "../dist/intake/publication.js";
import { createIntakeRelease } from "../dist/intake/release.js";
import { createAuthorizer } from "../dist/persistence/authz.js";
import { MAX_DISCOVERY_PAGE, PersistenceError } from "../dist/persistence/contracts.js";
import { claimIntake } from "../dist/persistence/intake-state.js";
import { canonicalDigest } from "../dist/persistence/jcs.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { openPostgresStore } from "../dist/persistence/postgres/index.js";
import { openPglite } from "./support/persistence/pglite.mjs";

const actor = { id: "inspector" };
const grant = { id: "inspect", actorId: actor.id, recordTypes: "*", actions: ["intake.run", "intake.release"] };
const authorizer = createAuthorizer([grant]);
const at = "2026-05-14T12:00:00.000Z";
const releaseAt = "2026-05-15T12:00:00.000Z";
const observation = { kind: "pickle-import", detail: "secret-name incomplete coverage" };

async function publish(t, { store = createMemoryStore(), operationRef = "inspection", count = 1, multi = false,
  findings = [observation], incomplete = false, sealed = false, split = false, change } = {}) {
  t.after(() => store.close());
  const request = { path: "inputs", scannerVersion: "scanner-1", policyDigest: canonicalDigest("policy"),
    ...(sealed ? { embargo: { sealId: "set", releaseAt } } : {}) };
  const identity = { actorId: actor.id, capabilityId: grant.id };
  const requestDigest = intakeRequestDigest(canonicalIntakeRequest("intake.run", identity, request));
  const owner = "worker";
  const lease = await store.transact(async tx => {
    await claimIntake(tx, { operationRef, requestDigest, at });
    return claimIntake.lease.acquire(tx, { operationRef, requestDigest, at, owner });
  });
  const files = Array.from({ length: count }, (_, i) => ({
    path: `private-path-${i}.pkl`, size: i + 1, sha256: canonicalDigest(i),
    findings: i === count - 1 ? findings : [], incomplete: i === count - 1 && incomplete,
  }));
  const projection = projectIntake({ ...request, operationRef, timestamp: at, outcome: "observed", files,
    ...(sealed ? { embargoUntil: releaseAt } : {}) }, multi ? { maxRecordBytes: 2400 } : {});
  assert.equal(projection.overflow, false);
  const [, first, disposition, ...publicFindings] = projection.publicRecords;
  const parts = [first, ...(projection.continuations ?? [])];
  assert.equal(parts.length > 1, multi);
  change?.(parts, publicFindings);
  if (multi && change) disposition.partsDigest = canonicalDigest(parts.map(part => canonicalDigest(part)));
  const service = createIntakePublication({ store, authorizer, clock: () => at,
    ...(split ? { limits: { maxRecordsPerOperation: 3 } } : {}) });
  const result = await service.publish(actor, grant, { ...request, operationRef, projection, owner, fence: lease.lease.fence });
  assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  const id = disposition.revisionId;
  const read = (wrap = tx => tx) => store.transact(tx => readAdmissionIntake(wrap(tx), id));
  return { store, id, read, disposition, parts, publicFindings, sealed: projection.sealed };
}

function alterPoint(id, change) {
  return tx => ({ ...tx, async discover(query) {
    const page = await tx.discover(query);
    if (query.kind === "revision" && query.id === id) {
      const row = page.items[0];
      change(row);
      row.sha256 = canonicalDigest(row.record);
    }
    return page;
  } });
}

for (const split of [false, true]) {
  test(`v1 ${split ? "batched" : "compact"} verifies both public pins and returns only scoped facts`, async t => {
    const { read, parts: [part], disposition, publicFindings: [fact] } = await publish(t, { split });
    const points = [];
    const facts = await read(tx => ({ ...tx, discover(query) {
      if (query.kind === "revision") points.push(query.id);
      return tx.discover(query);
    } }));
    assert.ok(points.includes(disposition.revisionId) && points.includes(part.revisionId));
    const manifestRevisionId = part.revisionId;
    assert.deepEqual(facts, {
      intakeId: disposition.intakeId, intakeRevisionId: disposition.revisionId, operationRef: "inspection",
      disposition: "accepted-for-review",
      manifests: [{ manifestId: part.manifestId, manifestRevisionId, sha256: canonicalDigest(part) }],
      entries: [{ manifestRevisionId, entryKey: "file-1", presence: "present" }],
      findings: [{ findingId: fact.findingId, revisionId: fact.revisionId, manifestRevisionId,
        entryKey: "file-1", kind: "observation", incomplete: false }],
    });
  });
}

test("v1 rejects recomputed public hashes, swapped pins, incorrect receipts and absent discovery", async t => {
  const { store, read, id, parts: [part], publicFindings: [fact] } = await publish(t);
  const other = await publish(t, { store, operationRef: "other" });
  for (const wrap of [
    alterPoint(id, row => { row.record.manifest = other.disposition.manifest; }),
    alterPoint(id, row => { row.operationRef = "other"; }),
    alterPoint(part.revisionId, row => { row.record.components[0].presence = "missing"; }),
    alterPoint(part.revisionId, row => { row.record.basis = "assembled"; }),
    alterPoint(fact.revisionId, row => { row.record.finding.result.conclusion = "different"; }),
    tx => ({ ...tx, async operation(ref) { return { ...await tx.operation(ref), requestDigest: canonicalDigest("changed") }; } }),
    tx => ({ ...tx, discover: undefined }),
    tx => ({ ...tx, async discover(q) { return { ...await tx.discover(q), items: [] }; } }),
  ]) await assert.rejects(read(wrap), PersistenceError);
  await assert.rejects(store.transact(tx => readAdmissionIntake(tx, part.revisionId)), PersistenceError);
});

test("multipart keeps missing entries distinct from lost, reordered or corrupt parts", async t => {
  const { read, id, parts } = await publish(t, { count: 13, multi: true, change(pages) {
    pages[1].components[0].presence = "missing";
  } });
  const facts = await read();
  assert.deepEqual(facts.manifests.map(p => p.manifestRevisionId), parts.map(p => p.revisionId));
  assert.deepEqual(facts.entries.map(e => e.entryKey), Array.from({ length: 13 }, (_, i) => `file-${i + 1}`));
  assert.deepEqual(facts.entries.filter(e => e.presence === "missing"), [{
    manifestRevisionId: parts[1].revisionId, entryKey: parts[1].components[0].entryKey, presence: "missing",
  }]);
  for (const part of parts) {
    await assert.rejects(read(tx => ({ ...tx, revision: key => key === part.revisionId ? null : tx.revision(key) })), PersistenceError);
  }
  for (const wrap of [
    alterPoint(id, row => { row.record.partRevisionIds.reverse(); }),
    alterPoint(id, row => { row.record.partsDigest = canonicalDigest([]); }),
    tx => ({ ...tx, async revision(key) {
      const row = await tx.revision(key);
      if (key === parts[1].revisionId) {
        row.record.components[0].presence = "present";
        row.sha256 = canonicalDigest(row.record);
      }
      return row;
    } }),
  ]) await assert.rejects(read(wrap), PersistenceError);
});

test("later part pagination preserves every observation and the independent coverage summary", async t => {
  const { read, parts, publicFindings } = await publish(t, { multi: true, count: 12, incomplete: true,
    findings: Array(MAX_DISCOVERY_PAGE + 1).fill(observation) });
  const facts = await read();
  assert.deepEqual(facts.findings.map(f => f.revisionId), publicFindings.map(f => f.revisionId));
  assert.ok(facts.findings.every(f => f.entryKey === "file-12" && f.manifestRevisionId === parts.at(-1).revisionId && f.incomplete));
  assert.ok(facts.findings.slice(0, -1).every(f => f.kind === "observation"));
  assert.equal(facts.findings.at(-1).kind, "incomplete-coverage");
  assert.doesNotMatch(JSON.stringify(facts), /private-path|secret-name/);
  await assert.rejects(read(tx => ({ ...tx, async discover(q) {
    const page = await tx.discover(q);
    if (q.cursor) page.items.shift();
    return page;
  } })), PersistenceError);
});

test("sealed later-part observations appear only after release, with their own verified receipt", async t => {
  const { read, store, parts, sealed } = await publish(t, { multi: true, count: 10, sealed: true });
  const before = await read();
  assert.deepEqual(before.findings, []);
  assert.ok(!JSON.stringify(before).includes(sealed[0].payload.findingId));
  const release = createIntakeRelease({ store, authorizer, clock: () => releaseAt });
  const result = await release.release(actor, grant, { operationRef: "release" });
  assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  const after = await read();
  assert.deepEqual(after.findings, [{ findingId: sealed[0].payload.findingId, revisionId: sealed[0].payload.revisionId,
    manifestRevisionId: parts.at(-1).revisionId, entryKey: "file-10", kind: "observation", incomplete: false }]);
  await assert.rejects(read(tx => ({ ...tx, operation: ref => ref === "release" ? null : tx.operation(ref) })), PersistenceError);
  for (const targetKind of ["subject", "revision"]) {
    await assert.rejects(read(tx => ({ ...tx, async discover(q) {
      const page = await tx.discover(q);
      if (q.kind === "inbound" && q.targetKind === targetKind) {
        page.items = page.items.filter(link => link.subjectId !== sealed[0].payload.findingId);
      }
      return page;
    } })), PersistenceError);
  }
  await assert.rejects(read(tx => ({ ...tx, async discover(q) {
    const page = await tx.discover(q);
    if (q.kind === "inbound") page.index.indexedThrough--;
    return page;
  } })), PersistenceError);
});

test("PostgreSQL adapter reads the exact multipart intake despite another intake with identical files", async t => {
  const store = await openPostgresStore({ client: await openPglite(), ownsClient: true });
  const original = await publish(t, { store, multi: true, count: 10, incomplete: true });
  const other = await publish(t, { store, multi: true, count: 10, operationRef: "other" });
  const facts = await original.read();
  assert.deepEqual(facts.findings.map(f => f.findingId), original.publicFindings.map(f => f.findingId));
  assert.ok(facts.findings.every(f => f.manifestRevisionId === original.parts.at(-1).revisionId));
  assert.equal((await other.read()).findings.length, 1);
});

test("rejects a receipted Finding whose coverage selects another part", async t => {
  const { read } = await publish(t, { count: 11, multi: true, change(parts, [record]) {
    record.finding.scope.coverage = record.finding.scope.coverage.replace("file-11", "file-1");
  } });
  await assert.rejects(read(), PersistenceError);
});

test("package-level incomplete coverage carries no invented entry or eligibility", async t => {
  const { read } = await publish(t, { count: 0 });
  const facts = await read();
  assert.equal(facts.disposition, "needs-information");
  assert.deepEqual(facts.entries, []);
  assert.equal(facts.findings[0].entryKey, null);
  assert.equal(facts.findings[0].kind, "incomplete-coverage");
});
