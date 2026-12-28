import assert from "node:assert/strict";
import { test } from "node:test";
import { createIntakeRelease } from "../../../dist/intake/release.js";
import { createAdmissionCuration } from "../../../dist/persistence/admission-curation.js";
import { createAdmissionOperations } from "../../../dist/persistence/admission-operations.js";
import { privateAdmissionEvidence, repeatsSealedText } from "../../../dist/persistence/admission-private.js";
import { createAuthorizer } from "../../../dist/persistence/authz.js";
import { createArchiveService } from "../../../dist/persistence/export.js";
import { claimIntake, intakeClaim } from "../../../dist/persistence/intake-state.js";
import { dump } from "../persistence/conformance.mjs";
import { AT, RELEASE_AT, collections, decisionSet, policy, publishIntake } from "./fixtures.mjs";

const CANARY = "SEALED_CANARY_REPRO_941";
const RESTRICTED = "RESTRICTED_CANARY_REPRO_275";
const REF = "sealed-prose";

function setup(store, config = collections()) {
  const options = { store, authorizer: config.authorizer, clock: () => AT };
  const services = { ...createAdmissionCuration(options), ...createAdmissionOperations(options) };
  const invoke = (method, handle, record, operationRef) =>
    services[method](handle.actor, handle.grant, { operationRef, record });

  async function commit(method, handle, record, operationRef = method) {
    const result = await invoke(method, handle, record, operationRef);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.deepEqual(await store.read(async r => (await r.revision(record.revisionId)).record), record);
    return result.receipt;
  }

  // dump holds every public revision, event and operation.
  async function refuse(method, handle, record, run, operationRef = REF) {
    const before = await store.read(dump);
    const held = await run.readWithheld();
    const result = await invoke(method, handle, record, operationRef);
    assert.deepEqual(result, { status: "invalid", operationRef,
      error: { code: "invalid-record", message: "Admission operation failed" } });
    assert.deepEqual(await store.read(dump), before);
    await store.read(async reader => {
      assert.equal(await reader.operation(operationRef), null);
      assert.equal(await intakeClaim(reader, operationRef), null);
      assert.equal(await reader.revision(record.revisionId), null);
      if (method === "decide") assert.equal(await privateAdmissionEvidence(reader, record.revisionId), null);
    });
    assert.deepEqual(await run.readWithheld(), held);
  }
  return { store, core: config.core, commit, refuse };
}

async function exported(store) {
  const actor = { id: "archive-reader" };
  const grant = { id: "prose-export", actorId: actor.id, recordTypes: "*", actions: ["archive.export"] };
  const result = await createArchiveService({ store, authorizer: createAuthorizer([grant]), clock: () => AT })
    .exportArchive(actor, grant);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  return JSON.stringify(result.archive);
}

/** The same cases against any isolated store factory: memory, PGlite or PostgreSQL. */
export function register(open, label = open.name) {
  for (const [kind, text] of [["sealed", CANARY], ["restricted", RESTRICTED]]) {
    test(`${label} refuses a decision rationale that repeats a ${kind} Finding`, async t => {
      const store = await open(t);
      const s = setup(store);
      const run = await publishIntake(store, { public: true, sealed: CANARY, restricted: RESTRICTED });
      const { policy: p, candidate, decision } = decisionSet("declined", { run });
      await s.commit("publishPolicy", s.core.decide, p);
      await s.commit("submit", s.core.submit, candidate);
      await s.refuse("decide", s.core.decide, { ...decision, rationale: `Declined because of ${text}.` }, run);
      // The reference and the decision are free again once the text is gone.
      await s.commit("decide", s.core.decide, decision, REF);
      const archive = await exported(store);
      for (const hidden of [CANARY, RESTRICTED]) assert.ok(!archive.includes(hidden));
    });
  }

  test(`${label} accepts the same decision where no held Finding contains its text`, async t => {
    const store = await open(t);
    const s = setup(store);
    const run = await publishIntake(store, { public: true, sealed: "Another observation", restricted: true });
    const { policy: p, candidate, decision } = decisionSet("declined", { run });
    await s.commit("publishPolicy", s.core.decide, p);
    await s.commit("submit", s.core.submit, candidate);
    await s.commit("decide", s.core.decide, { ...decision, rationale: `Declined because of ${CANARY}.` });
  });

  test(`${label} refuses curation text that repeats a held Finding until its release`, async t => {
    const store = await open(t);
    const s = setup(store);
    const run = await publishIntake(store, { sealed: CANARY });
    const set = decisionSet("core", { run });
    const { core } = s;
    // A policy names no intake, a determination names it only through its manifests.
    await s.refuse("publishPolicy", core.decide, { ...set.policy, title: `Policy after ${CANARY}` }, run);
    await s.commit("publishPolicy", core.decide, set.policy);
    const candidate = { ...set.candidate, openQuestions: [`Is ${CANARY.toLowerCase()} relevant?`] };
    await s.refuse("submit", core.submit, candidate, run);
    const access = structuredClone(set.determination);
    access.basis.statement = `Permission recorded beside "${CANARY}".`;
    await s.refuse("determine", core.determine, access, run);
    // The operation reference is as public as the record.
    await s.refuse("determine", core.determine, set.determination, run, "ref:" + CANARY);

    const release = createIntakeRelease({ store, authorizer: run.authorizer, clock: () => RELEASE_AT });
    const released = await release.release(run.actor, run.grant, { operationRef: "release" });
    assert.equal(released.status, "succeeded", JSON.stringify(released));
    await s.commit("submit", core.submit, candidate, REF);
    await s.commit("determine", core.determine, access);
  });

  test(`${label} compares a record that names an intake with that intake only`, async t => {
    const store = await open(t);
    const s = setup(store);
    const held = await publishIntake(store, { sealed: CANARY });
    const run = await publishIntake(store, { operationRef: "separate-intake" });
    const set = decisionSet("core", { run });
    await s.commit("publishPolicy", s.core.decide, policy());
    await s.commit("submit", s.core.submit, { ...set.candidate, openQuestions: [CANARY] });
    const access = structuredClone(set.determination);
    access.basis.statement = `Permission recorded beside ${CANARY}.`;
    await s.commit("determine", s.core.determine, access);
    assert.equal((await held.readWithheld()).length, 1);
  });

  test(`${label} a swallowed prose refusal still aborts the transaction`, async t => {
    const store = await open(t);
    const run = await publishIntake(store, { sealed: CANARY });
    const before = await store.read(dump);
    const attempt = store.transact(async tx => {
      await claimIntake(tx, { operationRef: "swallowed", requestDigest: "0".repeat(64), at: AT });
      await assert.rejects(claimIntake.admission.checkTextAvailable(tx, [CANARY], [run.operationRef]));
    });
    await assert.rejects(attempt, error => error.code === "invalid-record" && !String(error.stack).includes(CANARY));
    assert.deepEqual(await store.read(dump), before);
    assert.equal(await store.read(reader => intakeClaim(reader, "swallowed")), null);
  });
}

/** Text rules, independent of a store. Runs once. */
export function registerMatching() {
  const conclusion = detail => ({ note: detail });
  const repeats = (text, payload) => repeatsSealedText([text])(payload);

  test("sealed text matching ignores layout and catches excerpts and distinctive values", () => {
    const long = "The loader opens a hidden network channel before reading weights, key tok-91af-77c2-e0";
    for (const text of [
      long, long.toUpperCase(), long.replaceAll(" ", "\n  "), long.replace("hidden", "hid\u200bden"),
      "Reviewers saw that it opens a hidden network channel before reading.",
      "See (tok-91af-77c2-e0).",
    ]) assert.equal(repeats(text, conclusion(long)), true, text);
    for (const text of ["The loader opens the archive before reading weights.", "A network channel.", "", "..."]) {
      assert.equal(repeats(text, conclusion(long)), false, text);
    }
  });

  test("short sealed text matches whole words only and blank text matches nothing", () => {
    assert.equal(repeats("Imports os at load time.", conclusion("os")), true);
    assert.equal(repeats("Those files are closed.", conclusion("os")), false);
    for (const blank of ["", "  ", "--"]) assert.equal(repeats("Any -- text.", conclusion(blank)), false);
  });

  test("a sealed pickle import is protected in its readable form, fixed summaries are not", async t => {
    const { createMemoryStore } = await import("../../../dist/persistence/memory-store.js");
    const store = createMemoryStore();
    t.after(() => store.close());
    const detail = JSON.stringify({ opcode: "GLOBAL", module: "posix", name: "system" });
    const nested = JSON.stringify({ member: "archive/data.pkl", detail });
    for (const [i, sealed] of [detail, nested].entries()) {
      const run = await publishIntake(store, { operationRef: "pickle-" + i, sealed, sealedGaps: 1 });
      const [observation, gap] = run.findings.sealed;
      assert.equal(repeats("It imports posix.system at load.", observation), true);
      assert.equal(repeats(observation.finding.result.conclusion, observation), true);
      assert.equal(repeats("A posix system.", observation), true);
      assert.equal(repeats("The operating system is unknown.", observation), false);
      assert.equal(repeats(gap.finding.result.conclusion, gap), false);
    }
  });
}
