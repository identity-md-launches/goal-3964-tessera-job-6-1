import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { searchAdmission } from "../../../dist/admission/views.js";
import { discover } from "../../../dist/persistence/discovery.js";
import { createAdmissionOperations } from "../../../dist/persistence/admission-operations.js";
import { createAdmissionCuration } from "../../../dist/persistence/admission-curation.js";
import { createAuthorizer } from "../../../dist/persistence/authz.js";
import { createArchiveService, readArchive, restoreArchive, writeArchiveDir } from "../../../dist/persistence/export.js";
import {
  AT, candidate, collections, decision, determination, openMemory, policy, publishIntake,
} from "./fixtures.mjs";

const CLI = fileURLToPath(new URL("../../../dist/cli/inspect.js", import.meta.url));
const ROOT = fileURLToPath(new URL("../../scratch/", import.meta.url));
const ok = result => {
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  return result.receipt;
};

async function populated(store, secret, operationRef, sealedGaps = 2) {
  const config = collections();
  const run = await publishIntake(store, {
    operationRef: "intake-" + operationRef,
    public: "visible intake control",
    sealed: secret,
    restricted: secret + " restricted detail",
    publicGaps: 2,
    sealedGaps,
  });
  const c = candidate({ run });
  const p = policy();
  const access = determination({ run });
  const curate = createAdmissionCuration({ store, authorizer: config.authorizer, clock: () => AT });
  ok(await curate.publishPolicy(config.core.decide.actor, config.core.decide.grant,
    { operationRef: operationRef + "-policy", record: p }));
  ok(await curate.submit(config.core.submit.actor, config.core.submit.grant,
    { operationRef: operationRef + "-candidate", record: c }));
  ok(await curate.determine(config.core.determine.actor, config.core.determine.grant,
    { operationRef: operationRef + "-access", record: access }));
  const d = decision({ outcome: "declined", run, candidate: c, policy: p });
  const operations = createAdmissionOperations({ store, authorizer: config.authorizer, clock: () => AT });
  ok(await operations.decide(config.core.decide.actor, config.core.decide.grant,
    { operationRef, record: d }));
  return { config, run };
}

async function exported(store, config) {
  const actor = { id: "archive-reader" };
  const grant = { id: "archive-reader-grant", actorId: actor.id, recordTypes: "*", actions: ["archive.export"] };
  const authorizer = createAuthorizer([...config.grants, grant], config.admission);
  const result = await createArchiveService({ store, authorizer, clock: () => AT }).exportArchive(actor, grant);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  return result.archive;
}

function inspect(directory, args) {
  const r = spawnSync(process.execPath, [CLI, "--archive", directory, ...args, "--json"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

/** Register this suite against any async open(t) that returns an isolated store. */
export function register(open) {
  test("privacy: export, restore, search and inspect keep sealed content opaque", async t => {
    const source = await open(t);
    const { config, run } = await populated(source, "SEALED_CANARY_ALPHA", "privacy-alpha");
    const archive = await exported(source, config);
    const parsed = readArchive(archive);
    assert.ok(parsed.revisions.some(row => row.recordType === "admission-decision"));
    const raw = JSON.stringify(archive);
    for (const f of [...run.findings.sealed, ...run.findings.restricted]) {
      for (const hidden of [f.detail, f.findingId, f.revisionId]) assert.ok(!raw.includes(hidden), String(hidden));
    }
    const restored = openMemory(t);
    const contents = await restoreArchive(restored, archive);
    assert.deepEqual(contents, parsed);
    const page = await searchAdmission(restored, { asOf: AT });
    assert.ok(page.items.some(item => item.recordType === "admission-decision"));
    assert.equal(page.items.find(item => item.recordType === "admission-decision").outcome, "declined");
    assert.ok(page.items.every(item => item.revisionId && item.subjectId));
    assert.deepEqual(readArchive(await exported(restored, config)), parsed);

    await mkdir(ROOT, { recursive: true });
    const dir = await mkdtemp(join(ROOT, "privacy-inspect-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeArchiveDir(dir, archive, "records");
    const listing = inspect(dir, ["--admission"]);
    assert.match(listing, /admission-decision/);
    const subjectId = (await searchAdmission(source, { asOf: AT })).items.find(item => item.recordType === "admission-decision").subjectId;
    assert.match(listing, /declined/);
    const decisionItem = (await searchAdmission(source, { asOf: AT })).items.find(item => item.recordType === "admission-decision");
    const history = await restored.read(reader => discover(reader, { kind: "history", id: decisionItem.subjectId }));
    assert.ok(history.items.length > 0);
    for (const hidden of ["SEALED_CANARY_ALPHA", "SEALED_CANARY_ALPHA restricted detail",
      ...run.findings.sealed.flatMap(f => [f.findingId, f.revisionId]),
      ...run.findings.restricted.flatMap(f => [f.findingId, f.revisionId])]) {
      assert.ok(!listing.includes(hidden), String(hidden));
    }
  });

  test("privacy: changing sealed content and IDs does not change public output", async t => {
    const a = await open(t), b = await open(t);
    const left = await populated(a, "SEALED_CANARY_LEFT", "privacy-case", 1);
    const right = await populated(b, "SEALED_CANARY_RIGHT", "privacy-case", 4);
    const view = store => searchAdmission(store, { asOf: AT }).then(page => page.items);
    const scrub = value => value.map(item => item.recordType === "intake-disposition"
      ? { ...item, subjectId: "intake", revisionId: "intake-revision" } : item);
    assert.deepEqual(scrub(await view(a)), scrub(await view(b)));
    for (const value of ["SEALED_CANARY_LEFT", "SEALED_CANARY_RIGHT", "restricted detail"]) {
      assert.ok(!JSON.stringify(await view(a)).includes(value));
    }
    assert.ok(left.run.findings.sealed.length && right.run.findings.sealed.length);
  });

  test("privacy: restored missing sealed evidence remains unknown, never complete", async t => {
    const store = await open(t);
    const { config, run } = await populated(store, "SEALED_CANARY_MISSING", "privacy-missing");
    const archive = await exported(store, config);
    const restored = openMemory(t);
    await restoreArchive(restored, archive);
    assert.ok(await restored.read(reader => reader.revision(run.disposition.revisionId)));
    const result = await restored.transact(async tx => {
      const { inspectPrivateAdmissionCoverage } = await import("../../../dist/persistence/admission-private.js");
      return inspectPrivateAdmissionCoverage(tx, "privacy-missing", run.parts.map(m => ({
        manifestId: m.manifestId, manifestRevisionId: m.revisionId,
      })));
    });
    assert.equal(result.evidenceStatus, "unknown");
    assert.equal(result.incompleteCoverage, true);
  });
}
