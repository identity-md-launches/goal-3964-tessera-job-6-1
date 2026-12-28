import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { searchAdmission } from "../../../dist/admission/views.js";
import { createIntakeRelease } from "../../../dist/intake/release.js";
import { createAdmissionCuration } from "../../../dist/persistence/admission-curation.js";
import { createAdmissionOperations } from "../../../dist/persistence/admission-operations.js";
import { privateAdmissionEvidence } from "../../../dist/persistence/admission-private.js";
import { createAuthorizer } from "../../../dist/persistence/authz.js";
import { createArchiveService, readArchive, restoreArchive, writeArchiveDir } from "../../../dist/persistence/export.js";
import { intakeClaim } from "../../../dist/persistence/intake-state.js";
import { dump } from "../persistence/conformance.mjs";
import { AT, RELEASE_AT, collections, decisionSet, publishIntake } from "./fixtures.mjs";

const CLI = fileURLToPath(new URL("../../../dist/cli/inspect.js", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../scratch/", import.meta.url));
const RESTRICTED_RELEASE_AT = "2099-01-01T00:00:00.000Z";

function succeeded(result) {
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  return result.receipt;
}

function privateValues(run) {
  return [...run.findings.sealed, ...run.findings.restricted]
    .flatMap(f => [f.findingId, f.revisionId, f.detail]);
}

function opaque(value, run) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const hidden of privateValues(run)) assert.ok(!text.includes(hidden), "Held Finding leaked");
}

async function setup(store, { foreignIntake = false } = {}) {
  const config = collections();
  const heldRun = await publishIntake(store, { public: true, sealed: true, restricted: true });
  const run = foreignIntake ? await publishIntake(store, { operationRef: "separate-intake" }) : heldRun;
  const set = decisionSet("both", { run });
  const options = { store, authorizer: config.authorizer, clock: () => AT };
  const curation = createAdmissionCuration(options);
  const ops = createAdmissionOperations(options);
  const invoke = (method, handle, record, operationRef) => (method in curation ? curation : ops)[method](
    handle.actor, handle.grant, { operationRef, record });
  const apply = async (method, handle, record, ref) => succeeded(await invoke(method, handle, record, ref));
  await apply("publishPolicy", config.core.decide, set.policy, "policy");
  await apply("submit", config.core.submit, set.candidate, "submit");
  return { store, config, heldRun, run, set, invoke, apply };
}

async function refuse(s, method, handle, record, proposed) {
  const before = await s.store.read(dump);
  const heldBefore = await s.heldRun.readWithheld();
  const result = await s.invoke(method, handle, record, "held-collision");
  assert.deepEqual(result, { status: "invalid", operationRef: "held-collision",
    error: { code: "invalid-record", message: "Admission operation failed" } });
  opaque(result, s.heldRun);
  assert.deepEqual(await s.store.read(dump), before, "Refusal must roll back every public effect");
  await s.store.read(async reader => {
    assert.equal(await intakeClaim(reader, "held-collision"), null, "No claim persisted");
    assert.equal(await reader.operation("held-collision"), null, "No receipt persisted");
    for (const row of proposed) {
      assert.equal(await reader.revision(row.revisionId), null);
      const subject = row.determinationId ?? row.decisionId ?? row.archiveRecordId;
      assert.equal(await reader.head(subject), null);
    }
    if (method === "decide") {
      assert.equal(await privateAdmissionEvidence(reader, record.revisionId), null, "No private evidence persisted");
    }
  });
  assert.deepEqual(await s.heldRun.readWithheld(), heldBefore, "Refusal must preserve held Findings");
}

async function checkPublicSurfaces(t, open, s) {
  const actor = { id: "archive-reader" };
  const grant = { id: "held-id-export", actorId: actor.id, recordTypes: "*", actions: ["archive.export"] };
  const service = createArchiveService({ store: s.store, authorizer: createAuthorizer([grant]), clock: () => AT });
  const result = await service.exportArchive(actor, grant);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  opaque(result.archive, s.heldRun);
  const parsed = readArchive(result.archive);
  const restored = await open(t);
  assert.deepEqual(await restoreArchive(restored, result.archive), parsed);
  for (const store of [s.store, restored]) {
    const page = await searchAdmission(store, { asOf: AT, limit: 100 });
    assert.equal(page.nextCursor, null);
    assert.ok(page.items.some(row => row.recordType === "intake-disposition"));
    assert.ok(page.items.some(row => row.recordType === "admission-decision"));
    opaque(page, s.heldRun);
  }
  await mkdir(SCRATCH, { recursive: true });
  const directory = await mkdtemp(join(SCRATCH, "held-ids-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeArchiveDir(directory, result.archive, "records");
  for (const args of [["--admission"], ["--archive-record", s.set.archives[0].archiveRecordId]]) {
    const inspected = spawnSync(process.execPath, [CLI, "--archive", directory, ...args, "--json"],
      { encoding: "utf8" });
    assert.equal(inspected.status, 0, inspected.stderr);
    opaque(inspected.stdout + inspected.stderr, s.heldRun);
  }
}

async function releaseHeld(s) {
  const { actor, grant, authorizer } = s.heldRun;
  for (const [kind, at] of [["sealed", RELEASE_AT], ["restricted", RESTRICTED_RELEASE_AT]]) {
    const release = createIntakeRelease({ store: s.store, authorizer, clock: () => at });
    const ref = "release-" + kind;
    const result = await release.release(actor, grant, { operationRef: ref });
    const receipt = succeeded(result);
    const finding = s.heldRun.findings[kind][0];
    assert.deepEqual(receipt.revisions.map(row => row.revisionId), [finding.revisionId]);
    assert.deepEqual((await s.store.read(r => r.revision(finding.revisionId))).record, finding);
    assert.deepEqual(succeeded(await release.release(actor, grant, { operationRef: ref })), receipt);
  }
  assert.deepEqual(await s.heldRun.readWithheld(), []);
}

/** Shared operation regressions, usable with memory, PGlite or a real PostgreSQL store. */
export function register(open, label = open.name) {
  for (const kind of ["sealed", "restricted"]) {
    for (const target of ["determination", "decision", "core", "registry"]) {
      test(`${label} refuses a ${kind} revision as a public ${target} and preserves release`, async t => {
        const s = await setup(await open(t));
        const { core } = s.config;
        const { set } = s;
        const finding = s.heldRun.findings[kind][0];
        const original = structuredClone(set);
        if (target === "determination") {
          set.determination.revisionId = finding.revisionId;
          await refuse(s, "determine", core.determine, set.determination, [set.determination]);
          await s.apply("determine", core.determine, original.determination, "held-collision");
        } else {
          await s.apply("determine", core.determine, set.determination, "access");
          if (target === "decision") {
            set.decision.revisionId = finding.revisionId;
          } else {
            // The operation derives archive rows from these reciprocal pins.
            set.decision.disposition[target].archiveRecord.archiveRecordRevisionId = finding.revisionId;
            set.archives.find(row => row.archiveClass === (target === "core" ? "core" : "historical-registry"))
              .revisionId = finding.revisionId;
          }
          await refuse(s, "decide", core.decide, set.decision, [set.decision, ...set.archives]);
        }
        // The failed reference is reusable, and valid local IDs still append atomically.
        const ref = target === "determination" ? "decide" : "held-collision";
        const receipt = await s.apply("decide", core.decide, original.decision, ref);
        assert.deepEqual(receipt.revisions.map(row => row.revisionId), original.records.map(row => row.revisionId));
        await checkPublicSurfaces(t, open, s);
        await releaseHeld(s);
      });
    }
  }

  test(`${label} held revision checks include Findings from another intake`, async t => {
    const s = await setup(await open(t), { foreignIntake: true });
    s.set.determination.revisionId = s.heldRun.findings.restricted[0].revisionId;
    await refuse(s, "determine", s.config.core.determine, s.set.determination, [s.set.determination]);
    await releaseHeld(s);
  });
}
