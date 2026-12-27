import assert from "node:assert/strict";
import test from "node:test";
import { runAdmission } from "../dist/persistence/admission-ledger.js";
import { createAuthorizer } from "../dist/persistence/authz.js";
import { PersistenceError } from "../dist/persistence/contracts.js";
import { claimIntake, intakeClaim } from "../dist/persistence/intake-state.js";
import { canonicalDigest } from "../dist/persistence/jcs.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";
import { createOperations } from "../dist/persistence/operations.js";
import { openPostgresStore } from "../dist/persistence/postgres/index.js";
import { openPglite } from "./support/persistence/pglite.mjs";

const at = "2026-03-01T10:00:00.000Z";
const id = (kind, n) => `urn:tessera:${kind}:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const collectionId = id("collection", 1);
const actor = { id: "submitter" };
const action = "admission.submit";

function grant(who, changes = {}) {
  return { id: `grant-${who.id}`, actorId: who.id, actions: [action], collectionId, recordTypes: "*", ...changes };
}

function authorizer(...grants) {
  return createAuthorizer(grants, {
    tesseraCore: { collectionId, designatedAuthority: "curator" }, collections: [],
  });
}

function fixture(store, n = 1) {
  const capability = grant(actor);
  return {
    store, actor, capability, authorizer: authorizer(capability), action, collectionId,
    operationRef: `submission-${n}`,
    clock: () => at,
    request: { revisionId: id("revision", n), scope: { text: "Uploaded files." }, privateNote: "private input" },
    async validateFresh(_tx, context) {
      return { records: [{
        schemaVersion: "1", recordType: "archive-candidate", candidateId: id("archive-candidate", 1),
        revisionId: context.request.revisionId, collectionId, proposedClasses: ["core"],
        subject: { kind: "unresolved", description: "Unidentified upload." },
        proposedScope: context.request.scope.text,
        submittedBy: { actorId: context.actorId, capabilityId: context.capabilityId, action, basis: "Submission grant." },
        evidence: [], openQuestions: ["Who published it?"], submittedAt: context.at, disclosure: { classification: "public" },
        ...(context.request.previousRevisionId ? { previousRevisionId: context.request.previousRevisionId, revisionReason: "Clarified scope." } : {}),
      }] };
    },
  };
}

for (const [label, open] of [
  ["memory", createMemoryStore],
  ["PostgreSQL adapter (PGlite)", async () => openPostgresStore({ client: await openPglite(), ownsClient: true })],
]) {
  test(`${label}: retry checks private equality before fresh validation, status verifies the public digest`, async t => {
    const store = await open();
    t.after(() => store.close());
    const options = fixture(store);
    const original = options.validateFresh;
    options.validateFresh = async (tx, context) => {
      assert(Object.isFrozen(context.request.scope));
      assert.equal(context.request.scope.text, "Uploaded files.");
      return original(tx, context);
    };
    const pending = runAdmission(options);
    options.request.scope.text = "Mutated after submission.";
    const first = await pending;
    assert.equal(first.status, "succeeded", JSON.stringify(first));
    assert.equal(first.replayed, false);
    options.request.scope.text = "Uploaded files.";
    options.validateFresh = async () => assert.fail("Fresh checks must be skipped on replay");
    let checked = false;
    options.verifyReplay = async (_reader, _context, receipt) => {
      assert.deepEqual(receipt, first.receipt);
      checked = true;
    };
    assert.deepEqual(await runAdmission(options), { ...first, replayed: true });
    assert(checked);
    const changed = await runAdmission({ ...options, request: { ...options.request, privateNote: "changed" } });
    assert.equal(changed.error?.code, "operation-ref-reused");
    const other = { id: "other-submitter" };
    const otherGrant = grant(other);
    const taken = await runAdmission({ ...options, actor: other, capability: otherGrant, authorizer: authorizer(otherGrant) });
    assert.equal(taken.error?.code, "operation-ref-reused");

    const lookup = createOperations(options);
    assert.deepEqual(await lookup.status(options.operationRef), { status: "succeeded", receipt: first.receipt });
    await store.read(async reader => {
      const [row] = await reader.listRevisions(0, 1);
      const [event] = await reader.listEvents(0, 1);
      const claim = await intakeClaim(reader, options.operationRef);
      assert.equal(event.evidenceRef, null);
      assert.notEqual(claim.requestDigest, first.receipt.requestDigest);
      assert.equal(first.receipt.requestDigest, canonicalDigest({
        actorId: actor.id, request: {
          operationRef: options.operationRef, type: "records.create", evidenceRef: null,
          records: [row.record], expectedHeads: { [row.subjectId]: null },
        },
      }));
    });
  });

  test(`${label}: failure after public and private writes rolls back and permits retry`, async t => {
    const store = await open();
    t.after(() => store.close());
    const options = fixture(store);
    const failed = await runAdmission({
      ...options,
      async validateFresh(tx, context) {
        const { records } = await options.validateFresh(tx, context);
        return { records, async appendPrivate(writer, rows) {
          assert.equal((await writer.revision(rows[0].revisionId))?.revisionId, rows[0].revisionId);
          await claimIntake(writer, { operationRef: "private-marker", requestDigest: canonicalDigest("marker"), at });
          throw new PersistenceError("unavailable", "private failure detail");
        } };
      },
    });
    assert.equal(failed.error?.code, "unavailable");
    assert(!JSON.stringify(failed).includes("private failure detail"));
    await store.read(async reader => {
      assert.equal(await intakeClaim(reader, "private-marker"), null);
      assert.equal(await intakeClaim(reader, options.operationRef), null);
      assert.equal(await reader.operation(options.operationRef), null);
      assert.equal((await reader.counts()).revisions, 0);
      assert.equal((await reader.counts()).events, 0);
    });
    assert.equal((await runAdmission(options)).status, "succeeded");
  });
}

test("a lost commit reply returns the durable original receipt", async t => {
  const store = createMemoryStore();
  t.after(() => store.close());
  const options = fixture(store);
  let committed;
  const lostReply = { ...store, async transact(work) {
    committed = await store.transact(work);
    throw new PersistenceError("unavailable", "Lost commit reply");
  } };
  const recovered = await runAdmission({ ...options, store: lostReply });
  assert.equal(committed.status, "succeeded");
  assert.deepEqual(recovered, { ...committed, replayed: true });
  assert.deepEqual(await runAdmission(options), recovered);
});

test("transaction rechecks the grant and collection with the current clock", async t => {
  const store = createMemoryStore();
  t.after(() => store.close());
  const options = fixture(store);
  const expiresAt = "2026-03-01T10:00:01.000Z";
  const capability = grant(actor, { expiresAt });
  const auth = {
    ...options, capability, authorizer: authorizer(capability),
    validateFresh: async () => assert.fail("Denied requests must skip fresh validation"),
  };
  const times = [at, expiresAt];
  assert.equal((await runAdmission({ ...auth, clock: () => times.shift() })).status, "denied");
  assert.equal((await runAdmission({ ...auth, collectionId: id("collection", 2) })).status, "denied");
  const invalid = await runAdmission({ ...auth, limits: { maxRequestBytes: 16 } });
  assert.equal(invalid.error?.code, "limit-exceeded");

  const otherCollection = await runAdmission({
    ...options,
    async validateFresh(tx, context) {
      const { records } = await options.validateFresh(tx, context);
      return { records: [{ ...records[0], collectionId: id("collection", 2) }] };
    },
  });
  assert.equal(otherCollection.error?.code, "invalid-record");
  assert.deepEqual(await createOperations(options).status(options.operationRef), { status: "unknown" });
});

test("serialized fresh validation gives one winner on a contested candidate head", async t => {
  const store = createMemoryStore();
  t.after(() => store.close());
  const first = await runAdmission(fixture(store));
  assert.equal(first.status, "succeeded");
  const previousRevisionId = first.receipt.revisions[0].revisionId;
  const updates = [2, 3].map(n => {
    const options = fixture(store, n);
    options.request.previousRevisionId = previousRevisionId;
    return runAdmission(options);
  });
  const results = await Promise.all(updates);
  const winner = results.find(result => result.status === "succeeded");
  assert.equal(winner?.receipt.type, "records.revise", JSON.stringify(results));
  assert.equal(results.find(result => result !== winner)?.error?.code, "stale-revision");
  assert.deepEqual(await createOperations({ ...fixture(store) }).status(winner.operationRef),
    { status: "succeeded", receipt: winner.receipt });
});
