import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readAdmissionIntake } from "../../../dist/admission/intake.js";
import { getArchiveRecord, searchAdmission } from "../../../dist/admission/views.js";
import { canonicalIntakeRequest, intakeRequestDigest } from "../../../dist/intake/identity.js";
import { projectIntake } from "../../../dist/intake/projection.js";
import { createIntakePublication } from "../../../dist/intake/publication.js";
import { createAdmissionCuration } from "../../../dist/persistence/admission-curation.js";
import { createAdmissionOperations } from "../../../dist/persistence/admission-operations.js";
import {
  inspectPrivateAdmissionCoverage, privateAdmissionEvidence,
} from "../../../dist/persistence/admission-private.js";
import { createAuthorizer } from "../../../dist/persistence/authz.js";
import {
  createArchiveService, readArchive, restoreArchive, writeArchiveDir,
} from "../../../dist/persistence/export.js";
import { claimIntake } from "../../../dist/persistence/intake-state.js";
import { canonicalDigest } from "../../../dist/persistence/jcs.js";
import { AT, RELEASE_AT, collections, decisionSet } from "./fixtures.mjs";

const CLI = fileURLToPath(new URL("../../../dist/cli/inspect.js", import.meta.url));
const ROOT = fileURLToPath(new URL("../../scratch/", import.meta.url));
const SEALED = "SEALED_OBSERVATION_1d45";
const RESTRICTED = "RESTRICTED_OBSERVATION_b409";
const PUBLIC = "VISIBLE_OBSERVATION_7be1";
const operationRef = "mixed-intake";
const clock = () => AT;
const request = {
  path: "inputs", scannerVersion: "scanner-1", policyDigest: canonicalDigest("policy"),
  embargo: { sealId: "observations", releaseAt: RELEASE_AT },
};

// Project once so even random revision IDs and the restricted observation's
// entry stay fixed. Only the tail of the private gap list varies between runs.
function seed() {
  const files = Array.from({ length: 13 }, (_, i) => ({
    path: `input-${i}.pkl`, size: i + 1, sha256: canonicalDigest(i),
    findings: [], incomplete: [1, 2, 5, 6, 7, 8].includes(i),
  }));
  for (const [i, detail] of [[0, PUBLIC], [3, RESTRICTED], [4, SEALED]]) {
    files[i].findings.push({ kind: "pickle-import", detail });
  }
  const projection = projectIntake({ ...request, operationRef, timestamp: AT, outcome: "observed", files },
    { maxRecordBytes: 2400 });
  assert.equal(projection.overflow, false);
  const [restricted, sealed, ...gaps] = projection.publicRecords.splice(6);
  assert.ok(restricted.finding.result.conclusion.includes(RESTRICTED));
  assert.ok(sealed.finding.result.conclusion.includes(SEALED));
  assert.equal(gaps.length, 4);
  projection.sealed = [
    { payload: restricted, releaseAt: "2099-01-01T00:00:00.000Z" },
    ...[sealed, ...gaps].map(payload => ({ payload, releaseAt: RELEASE_AT })),
  ];
  return projection;
}

function succeeded(result) {
  assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  return result;
}

async function publish(store, projection) {
  const actor = { id: "inspector" };
  const grant = { id: "inspect", actorId: actor.id, recordTypes: "*", actions: ["intake.run"] };
  const identity = { actorId: actor.id, capabilityId: grant.id };
  const requestDigest = intakeRequestDigest(canonicalIntakeRequest("intake.run", identity, request));
  const owner = "privacy-worker";
  const { lease } = await store.transact(async tx => {
    await claimIntake(tx, { operationRef, requestDigest, at: AT });
    return claimIntake.lease.acquire(tx, { operationRef, requestDigest, at: AT, owner });
  });
  const service = createIntakePublication({ store, clock, authorizer: createAuthorizer([grant]) });
  return succeeded(await service.publish(actor, grant, {
    ...request, operationRef, projection, owner, fence: lease.fence,
  }));
}

async function exportPublic(store) {
  const actor = { id: "archive-reader" };
  const grant = { id: "export", actorId: actor.id, recordTypes: "*", actions: ["archive.export"] };
  const service = createArchiveService({ store, clock, authorizer: createAuthorizer([grant]) });
  return succeeded(await service.exportArchive(actor, grant));
}

function checkListing(page, decision, archive) {
  assert.equal(page.nextCursor, null);
  const item = page.items.find(row => row.revisionId === decision.revisionId);
  assert.equal(item?.outcome, decision.disposition.outcome);
  assert.ok(page.items.some(row => row.revisionId === archive.revisionId && row.subjectId === archive.archiveRecordId));
  assert.ok(page.items.some(row => row.revisionId === archive.intake.intakeRevisionId));
}

function checkView(view, decision, archive) {
  assert.equal(view?.revisionId, archive.revisionId);
  assert.deepEqual(view.decision, { decisionRevisionId: decision.revisionId, outcome: decision.disposition.outcome });
  assert.equal(view.intake.verified, true);
}

async function views(store, decision, archive) {
  const page = await searchAdmission(store, { asOf: AT });
  const view = await getArchiveRecord(store, archive.archiveRecordId, { asOf: AT });
  checkListing(page, decision, archive);
  checkView(view, decision, archive);
  return { page, view };
}

function inspect(dir, ...args) {
  // Run the real CLI at the same instant as the parent, including freshness.asOf.
  const freeze = `import { mock } from "node:test"; mock.timers.enable({ apis: ["Date"], now: ${Date.parse(AT)} });`;
  const result = spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(freeze), CLI, "--archive", dir, ...args, "--json",
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal((report.view ?? report).freshness.asOf, AT);
  return { report, output: result.stdout };
}

async function exercise(t, open, outcome, projection, count) {
  const store = await open(t);
  projection.sealed.length = 2 + count;
  const publication = await publish(store, projection);
  const [, first, disposition] = projection.publicRecords;
  const facts = await store.transact(tx => readAdmissionIntake(tx, disposition.revisionId));
  const intake = { intakeId: facts.intakeId, intakeRevisionId: facts.intakeRevisionId };
  const run = { facts, intake, parts: [first, ...projection.continuations] };
  const coverage = db => db.transact(tx => inspectPrivateAdmissionCoverage(tx, operationRef, facts.manifests));
  const local = await coverage(store);
  assert.equal(local.evidenceStatus, "verified");
  assert.equal(local.sealedGaps.length, count);
  assert.equal(local.sealedObservations.length, 2);

  const { authorizer, core } = collections();
  const options = { store, clock, authorizer };
  const curate = createAdmissionCuration(options);
  const ops = createAdmissionOperations(options);
  const { policy, candidate, determination, decision, archives: [archive] } = decisionSet(outcome, { run });
  const publicGaps = facts.findings.filter(f => f.incomplete).map(f => ({
    findingId: f.findingId, findingRevisionId: f.revisionId, coverage: "incomplete",
    clauseKey: "limited", statement: `Inspection of ${f.entryKey} was limited to available metadata.`,
  }));
  assert.equal(publicGaps.length, 2);
  decision.disposition.core.incompleteCoverage = structuredClone(publicGaps);
  const privateGaps = projection.sealed.slice(2).map(({ payload }, i) => ({
    findingId: payload.findingId, findingRevisionId: payload.revisionId, coverage: "incomplete",
    clauseKey: "limited", statement: `PRIVATE_REASON_9cf2_${i} inspection stopped at the scanner limit.`,
  }));
  const apply = async (method, { actor, grant }, record, extra = {}) =>
    succeeded(await method(actor, grant, { operationRef: record.recordType, record, ...extra }));
  const operations = [
    publication,
    await apply(curate.publishPolicy, core.decide, policy),
    await apply(curate.submit, core.submit, candidate),
    await apply(curate.determine, core.determine, determination),
    await apply(ops.decide, core.decide, decision, { privateIncompleteCoverage: structuredClone(privateGaps) }),
  ];
  const evidence = db => db.transact(tx => privateAdmissionEvidence(tx, decision.revisionId));
  const saved = await evidence(store);
  assert.deepEqual(saved.privateIncompleteCoverage, privateGaps);
  assert.deepEqual(saved.findings.map(f => [f.findingId, f.findingRevisionId]).sort(),
    projection.sealed.map(({ payload: f }) => [f.findingId, f.revisionId]).sort());

  const exported = await exportPublic(store);
  const parsed = readArchive(exported.archive);
  assert.ok(JSON.stringify(parsed).includes(PUBLIC));
  const restored = await open(t);
  const contents = await restoreArchive(restored, exported.archive);
  assert.deepEqual(contents, parsed);
  const imported = await coverage(restored);
  assert.equal(imported.evidenceStatus, "unknown");
  assert.equal(imported.incompleteCoverage, true);
  assert.equal(await evidence(restored), null);
  for (const db of [store, restored]) {
    await db.read(async reader => {
      const d = (await reader.revision(decision.revisionId)).record;
      const a = (await reader.revision(archive.revisionId)).record;
      assert.deepEqual(d.disposition.core.incompleteCoverage, publicGaps);
      assert.deepEqual(a.incompleteCoverage, publicGaps);
      assert.equal(a.coverage.kind, outcome === "partial" ? "partial" : "stated-scope");
    });
  }
  const reexported = await exportPublic(restored);
  assert.deepEqual(reexported, exported);
  const original = await views(store, decision, archive);
  const restoredViews = await views(restored, decision, archive);
  assert.deepEqual(restoredViews, original);

  await mkdir(ROOT, { recursive: true });
  const dir = await mkdtemp(join(ROOT, "r2-privacy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeArchiveDir(dir, exported.archive, "records");
  const listing = inspect(dir, "--admission");
  const detail = inspect(dir, "--archive-record", archive.archiveRecordId);
  checkListing(listing.report, decision, archive);
  checkView(detail.report.view, decision, archive);

  const outputs = { operations, exported, contents, reexported, original, restoredViews,
    admission: listing.output, archiveRecord: detail.output };
  const hidden = [SEALED, RESTRICTED, "PRIVATE_REASON_9cf2", "privateIncompleteCoverage",
    ...projection.sealed.flatMap(({ payload }) => [payload.findingId, payload.revisionId])];
  for (const [name, value] of Object.entries(outputs)) {
    const text = JSON.stringify(value);
    for (const token of hidden) assert.ok(!text.includes(token), `${name} exposed ${token}`);
  }
  return outputs;
}

export function register(open, label = open.name) {
  for (const outcome of ["core", "partial"]) {
    test(`${label} ${outcome} keeps mixed gap evidence private across restore, search and inspect`, async t => {
      // Both stores timestamp their discovery indexes at write time.
      t.mock.timers.enable({ apis: ["Date"], now: Date.parse(AT) });
      const projection = seed();
      const one = await exercise(t, open, outcome, structuredClone(projection), 1);
      const four = await exercise(t, open, outcome, structuredClone(projection), 4);
      assert.deepEqual(four, one);
    });
  }
}
