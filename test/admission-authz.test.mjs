import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ADMISSION_ACTIONS, CAPABILITY_ACTIONS, createAuthorizer, createMemoryStore, createOperations, TARGETLESS_ACTIONS,
} from "../dist/persistence/index.js";

const AT = "2026-06-01T00:00:00.000Z";
const CORE = "collection:tessera-core";
const REGISTRY = "collection:registry";
const OTHER = "collection:other";
const JUDGING = ["admission.decide", "access.determine"];

const authority = () => ({
  tesseraCore: { collectionId: CORE, designatedAuthority: "steward" },
  collections: [
    { collectionId: REGISTRY, curators: ["rita", "steward"] },
    { collectionId: OTHER, curators: ["oscar"] },
  ],
});
const grant = (changes = {}) => ({
  id: "grant:1", actorId: "rita", actions: ["admission.decide"], recordTypes: "*", collectionId: REGISTRY, ...changes,
});
/** Asks for exactly what the grant names, unless `changes` says otherwise. */
const ask = (authorizer, capability, changes = {}) => authorizer.authorize({
  actor: { id: capability.actorId }, capability, action: capability.actions[0],
  collectionId: capability.collectionId, targets: [], at: AT, ...changes,
});
const reasonOf = (decision) => {
  if (decision.allowed) return "allowed";
  assert.equal(decision.message, `Authorization denied (${decision.reason})`);
  return decision.reason;
};
const decide = (capability, changes, admission = authority()) =>
  reasonOf(ask(createAuthorizer([capability], admission), capability, changes));

test("admission actions are a separate frozen list; the unscoped lists are unchanged", () => {
  assert.deepEqual([...ADMISSION_ACTIONS], ["admission.submit", "admission.decide", "access.determine"]);
  assert.ok(Object.isFrozen(ADMISSION_ACTIONS));
  for (const action of ADMISSION_ACTIONS) {
    assert.ok(!CAPABILITY_ACTIONS.includes(action) && !TARGETLESS_ACTIONS.includes(action));
  }
});

test("each action is allowed only by a grant naming it, and never by another", () => {
  for (const action of ADMISSION_ACTIONS) {
    const capability = grant({ actions: [action] });
    const authorizer = createAuthorizer([capability], authority());
    assert.deepEqual(ask(authorizer, capability), { allowed: true, actorId: "rita", capabilityId: "grant:1" });
    for (const other of [...ADMISSION_ACTIONS, ...CAPABILITY_ACTIONS].filter(name => name !== action)) {
      assert.equal(reasonOf(ask(authorizer, capability, { action: other })), "action-not-granted");
      assert.equal(reasonOf(ask(authorizer, capability, { action: other, collectionId: undefined })), "action-not-granted");
    }
    for (const forged of ["admission", "admission.*", "*", undefined, null, [action]]) {
      assert.equal(reasonOf(ask(authorizer, capability, { action: forged })), "action-not-granted");
    }
    // Every legacy action together implies none, even for a curator.
    const legacy = { id: "legacy", actorId: "rita", actions: [...CAPABILITY_ACTIONS], recordTypes: "*" };
    assert.equal(decide(legacy, { action, collectionId: REGISTRY }), "action-not-granted");
  }
});

test("grants of two collections stay isolated for all three actions, with the same holder", () => {
  const admission = authority();
  admission.collections[1].curators.push("rita");
  for (const action of ADMISSION_ACTIONS) {
    const first = grant({ actions: [action] });
    const second = grant({ id: "grant:2", actions: [action], collectionId: OTHER });
    const authorizer = createAuthorizer([first, second], admission);
    assert.equal(reasonOf(ask(authorizer, first)), "allowed");
    assert.equal(reasonOf(ask(authorizer, second)), "allowed");
    assert.equal(reasonOf(ask(authorizer, first, { collectionId: OTHER })), "collection-out-of-scope");
    assert.equal(reasonOf(ask(authorizer, second, { collectionId: REGISTRY })), "collection-out-of-scope");
    assert.equal(reasonOf(ask(authorizer, first, { collectionId: CORE })), "collection-out-of-scope");
  }
});

test("one check per affected collection allows an operation only when every grant holds", () => {
  const core = grant({ id: "core", actorId: "steward", collectionId: CORE });
  const registry = grant({ id: "registry", actorId: "steward" });
  const authorizer = createAuthorizer([core, registry], authority());
  const check = (capabilities) => [CORE, REGISTRY].map((collectionId, i) =>
    reasonOf(ask(authorizer, capabilities[i], { collectionId })));
  assert.deepEqual(check([core, registry]), ["allowed", "allowed"]);
  assert.deepEqual(check([core, core]), ["allowed", "collection-out-of-scope"]);
  assert.deepEqual(check([registry, registry]), ["collection-out-of-scope", "allowed"]);
});

test("a request must name exactly one collection", () => {
  for (const action of ADMISSION_ACTIONS) {
    const capability = grant({ actions: [action] });
    for (const collectionId of [undefined, null, "", "*", 1, [REGISTRY], [REGISTRY, CORE], { id: REGISTRY },
      `${REGISTRY}\n`, ` ${REGISTRY}`, "a".repeat(129)]) {
      assert.equal(decide(capability, { collectionId }), "malformed");
    }
    assert.equal(decide(capability, { collectionId: REGISTRY.toUpperCase() }), "collection-out-of-scope");
    for (const targets of [[{ recordType: "model", subjectId: "a" }], [{}], null, undefined, "none", { length: 0 }]) {
      assert.equal(decide(capability, { targets }), "malformed");
    }
    const { collectionId: _, ...absent } = {
      actor: { id: "rita" }, capability, action, targets: [], at: AT, collectionId: REGISTRY,
    };
    assert.equal(reasonOf(createAuthorizer([capability], authority()).authorize(absent)), "malformed");
  }
});

test("an admission grant names one action and one collection, with no record filter", () => {
  for (const action of ADMISSION_ACTIONS) {
    const { collectionId: _, ...unscoped } = grant({ actions: [action] });
    const invalid = [
      unscoped,
      ...[undefined, null, "", "*", "collection:*", 1, [REGISTRY], [REGISTRY, OTHER], `${REGISTRY}\n`]
        .map(collectionId => grant({ actions: [action], collectionId })),
      ...ADMISSION_ACTIONS.filter(name => name !== action).map(other => grant({ actions: [action, other] })),
      ...CAPABILITY_ACTIONS.map(other => grant({ actions: [other, action] })),
      grant({ actions: [action, action] }),
      grant({ actions: [action], recordTypes: ["model"] }),
      grant({ actions: [action], subjects: ["a"] }),
      grant({ actions: [action], collectionIds: [REGISTRY] }),
    ];
    const issued = createAuthorizer([], authority());
    for (const capability of invalid) {
      assert.throws(() => createAuthorizer([capability], authority()), TypeError);
      assert.equal(reasonOf(ask(issued, capability, { action, collectionId: REGISTRY })), "malformed");
    }
  }
  for (const actions of [["admission"], ["admission.*"], ["access.*"], ["Admission.decide"], ["*"]]) {
    assert.throws(() => createAuthorizer([grant({ actions })], authority()), TypeError);
  }
});

test("only the collection's own curators judge; submitting needs a grant but no curatorship", () => {
  for (const action of JUDGING) {
    assert.equal(decide(grant({ actions: [action] })), "allowed");
    assert.equal(decide(grant({ actions: [action], actorId: "oscar" })), "not-curator");
    assert.equal(decide(grant({ actions: [action], collectionId: OTHER })), "not-curator");
    assert.equal(decide(grant({ actions: [action], actorId: "Rita" })), "not-curator");
    const empty = { ...authority(), collections: [{ collectionId: REGISTRY, curators: [] }] };
    assert.equal(decide(grant({ actions: [action] }), {}, empty), "not-curator");
  }
  const submit = { actions: ["admission.submit"], actorId: "visitor" };
  for (const collectionId of [CORE, REGISTRY, OTHER]) assert.equal(decide(grant({ ...submit, collectionId })), "allowed");
  // Curatorship alone grants nothing.
  const authorizer = createAuthorizer([], authority());
  for (const action of ADMISSION_ACTIONS) {
    assert.equal(reasonOf(ask(authorizer, grant(), { action, capability: undefined })), "no-capability");
  }
});

test("Tessera Core is judged only by its designated authority, with a grant for each action", () => {
  for (const action of JUDGING) {
    const other = JUDGING.find(name => name !== action);
    const steward = grant({ actions: [action], actorId: "steward", collectionId: CORE });
    assert.equal(decide(steward), "allowed");
    assert.equal(decide(steward, { action: other }), "action-not-granted");
    for (const actorId of ["rita", "oscar", "visitor", "tessera", "Steward"]) {
      assert.equal(decide({ ...steward, actorId }), "not-designated-authority");
    }
    // Designation covers Core alone.
    assert.equal(decide({ ...steward, collectionId: OTHER }), "not-curator");
    // It follows configuration: neither the actor nor the collection is built in.
    const moved = authority();
    moved.tesseraCore.designatedAuthority = "rita";
    assert.equal(decide(steward, {}, moved), "not-designated-authority");
    assert.equal(decide({ ...steward, actorId: "rita" }, {}, moved), "allowed");
    moved.tesseraCore.collectionId = "collection:new-core";
    assert.equal(decide(steward, {}, moved), "unknown-collection");
  }
});

test("request data cannot claim designation, curatorship or another actor's grant", () => {
  const capability = grant({ actorId: "visitor", collectionId: CORE });
  const claims = {
    admission: { tesseraCore: { collectionId: CORE, designatedAuthority: "visitor" }, collections: [] },
    designatedAuthority: "visitor", tesseraCore: { designatedAuthority: "visitor" }, curators: ["visitor"],
  };
  assert.equal(decide(capability, claims), "not-designated-authority");
  assert.equal(decide(capability, { actor: { id: "visitor", designatedAuthority: true, curator: true } }), "not-designated-authority");
  assert.equal(decide(capability, { actor: { id: "steward" } }), "actor-mismatch");
  assert.equal(decide(capability, { actor: undefined }), "no-actor");
  assert.equal(decide(grant({ actorId: "visitor", collectionId: "collection:made-up" }), claims), "unknown-collection");
});

test("without an admission authority every admission action is denied", () => {
  for (const action of ADMISSION_ACTIONS) {
    const capability = grant({ actions: [action] });
    assert.equal(reasonOf(ask(createAuthorizer([capability]), capability)), "unknown-collection");
  }
});

test("forged and mutated grants are refused, and an exact restoration works again", () => {
  const capability = grant();
  const authorizer = createAuthorizer([capability], authority());
  const refused = (changes) => assert.equal(reasonOf(ask(authorizer, capability, changes)), "unknown-capability");
  refused({ capability: { ...capability } });
  refused({ capability: structuredClone(capability) });
  refused({ capability: grant({ collectionId: OTHER }), collectionId: OTHER });
  assert.equal(reasonOf(ask(createAuthorizer([grant()], authority()), capability)), "unknown-capability");
  capability.collectionId = CORE;
  refused();
  refused({ collectionId: REGISTRY });
  capability.collectionId = REGISTRY;
  capability.actions[0] = "access.determine";
  refused({ action: "access.determine" });
  refused({ action: "admission.decide" });
  capability.actions[0] = "admission.decide";
  capability.actorId = "steward";
  refused();
  capability.actorId = "rita";
  capability.expiresAt = "2030-01-01T00:00:00.000Z";
  refused();
  delete capability.expiresAt;
  assert.equal(reasonOf(ask(authorizer, capability)), "allowed");
  delete capability.collectionId;
  assert.equal(reasonOf(ask(authorizer, capability, { collectionId: REGISTRY })), "malformed");
});

test("the authority is copied once: later edits change nothing", () => {
  const config = authority();
  const registry = grant({ actorId: "visitor" });
  const core = grant({ id: "grant:2", actorId: "visitor", collectionId: CORE });
  const rita = grant({ id: "grant:3" });
  const authorizer = createAuthorizer([registry, core, rita], config);
  config.collections[0].curators.splice(0, 2, "visitor");
  config.tesseraCore.designatedAuthority = "visitor";
  assert.equal(reasonOf(ask(authorizer, registry)), "not-curator");
  assert.equal(reasonOf(ask(authorizer, core)), "not-designated-authority");
  assert.equal(reasonOf(ask(authorizer, rita)), "allowed");
});

test("a malformed authority fails at configuration", () => {
  const { tesseraCore, collections } = authority();
  const [registry] = collections;
  const one = (entry) => ({ tesseraCore, collections: [entry] });
  let read = 0;
  const hole = new Array(1);
  for (const invalid of [
    null, 1, [], "steward", {}, { collections }, { tesseraCore }, { tesseraCore: undefined, collections },
    { tesseraCore, collections, globalCurators: ["rita"] },
    { tesseraCore: { ...tesseraCore, designatedAuthority: "*" }, collections },
    { tesseraCore: { ...tesseraCore, designatedAuthority: ["steward", "rita"] }, collections },
    { tesseraCore: { ...tesseraCore, collectionId: "*" }, collections },
    { tesseraCore: { ...tesseraCore, extra: true }, collections },
    { tesseraCore, collections: {} }, { tesseraCore, collections: hole }, { tesseraCore, collections: "all" },
    // Core has no curators beside its designated authority, and no collection is listed twice.
    one({ collectionId: CORE, curators: ["rita"] }), { tesseraCore, collections: [registry, registry] },
    one({ ...registry, collectionId: "*" }), one({ ...registry, curators: "*" }), one({ ...registry, curators: ["*"] }),
    one({ ...registry, curators: ["rita", "rita"] }), one({ ...registry, curators: hole }), one({ ...registry, curators: [1] }),
    one({ collectionId: REGISTRY }), one({ ...registry, extra: true }), one(Object.create(registry)),
    one({ collectionId: REGISTRY, get curators() { read++; return ["rita"]; } }),
  ]) assert.throws(() => createAuthorizer([], invalid), { name: "TypeError", message: "Invalid admission authority" });
  assert.equal(read, 0);
});

test("validity uses the supplied clock and a half-open interval", () => {
  for (const action of ADMISSION_ACTIONS) {
    const capability = grant({ actions: [action], notBefore: AT, expiresAt: "2026-07-01T00:00:00.000Z" });
    assert.equal(decide(capability), "allowed");
    assert.equal(decide(capability, { at: "2026-05-31T23:59:59.999Z" }), "not-yet-valid");
    assert.equal(decide(capability, { at: "2026-06-30T23:59:59.999Z" }), "allowed");
    assert.equal(decide(capability, { at: "2026-07-01T00:00:00.000Z" }), "expired");
    for (const at of [undefined, "2026-06-01", 0]) assert.equal(decide(capability, { at }), "malformed");
  }
});

test("hostile inputs are denied without running grant getters or throwing", () => {
  const capability = grant();
  const authorizer = createAuthorizer([capability], authority());
  const { collectionId: _, ...unscoped } = grant();
  const withGetter = (value, get) => Object.defineProperty({ ...value }, "collectionId", { enumerable: true, get });
  const fail = () => { throw new Error("private"); };
  const request = { actor: { id: "rita" }, capability, action: "admission.decide", targets: [], at: AT };
  assert.equal(reasonOf(authorizer.authorize(withGetter(request, fail))), "malformed");
  // The collection is read once, so it cannot be checked as one value and matched as another.
  let reads = 0;
  const shifting = withGetter(request, () => reads++ === 0 ? OTHER : REGISTRY);
  assert.equal(reasonOf(authorizer.authorize(shifting)), "collection-out-of-scope");
  assert.equal(reads, 1);
  assert.equal(reasonOf(ask(authorizer, capability, { capability: withGetter(unscoped, fail) })), "malformed");
  const inherited = Object.assign(Object.create({ collectionId: REGISTRY }), unscoped);
  assert.throws(() => createAuthorizer([inherited], authority()), TypeError);
});

test("legacy grants work as before beside an authority, and take no collection", async () => {
  const requests = CAPABILITY_ACTIONS.map(action =>
    ({ action, targets: action.startsWith("records.") ? [{ recordType: "model", subjectId: "a" }] : [] }));
  for (const request of requests) {
    const capability = { id: "legacy", actorId: "rita", actions: [request.action], recordTypes: "*" };
    for (const admission of [undefined, authority()]) {
      const authorizer = createAuthorizer([capability], admission);
      const expected = { allowed: true, actorId: "rita", capabilityId: "legacy" };
      assert.deepEqual(ask(authorizer, capability, request), expected);
      assert.equal(reasonOf(ask(authorizer, capability, { ...request, collectionId: REGISTRY })), "malformed");
    }
    assert.throws(() => createAuthorizer([{ ...capability, collectionId: REGISTRY }], authority()), TypeError);
    assert.throws(() => createAuthorizer([{ ...capability, collectionId: undefined }], authority()), TypeError);
  }
  // An admission grant is no record permission at the service that writes records.
  const capability = grant();
  const operations = createOperations({
    store: createMemoryStore(), authorizer: createAuthorizer([capability], authority()), clock: () => AT,
  });
  const record = JSON.parse(readFileSync(new URL("../fixtures/canonical/artifact/valid/minimal.json", import.meta.url), "utf8"));
  const result = await operations.write({ id: "rita" }, capability, {
    operationRef: "op-1", type: "records.create", records: [record],
    expectedHeads: { [record.artifactId]: null }, evidenceRef: "urn:tessera:evidence:admission",
  });
  assert.equal(result.status, "denied");
  assert.equal(result.error?.details?.reason, "action-not-granted");
});
