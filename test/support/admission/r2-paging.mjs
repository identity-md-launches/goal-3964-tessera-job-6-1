import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { getArchiveRecord, searchAdmission } from "../../../dist/admission/views.js";
import { createAdmissionCuration } from "../../../dist/persistence/admission-curation.js";
import { createAdmissionOperations } from "../../../dist/persistence/admission-operations.js";
import { createAuthorizer } from "../../../dist/persistence/authz.js";
import { createArchiveService, writeArchiveDir } from "../../../dist/persistence/export.js";
import { AT, collections, decisionSet, publishIntake } from "./fixtures.mjs";

const cli = fileURLToPath(new URL("../../../dist/cli/inspect.js", import.meta.url));
const scratch = fileURLToPath(new URL("../../scratch/", import.meta.url));

async function populate(store) {
  const { core, grants, admission } = collections();
  const actor = { id: "archive-reader" };
  const grant = { id: "archive-reader-grant", actorId: actor.id, recordTypes: "*", actions: ["archive.export"] };
  const options = { store, authorizer: createAuthorizer([...grants, grant], admission), clock: () => AT };
  const curate = createAdmissionCuration(options);
  const ops = createAdmissionOperations(options);
  const set = decisionSet("both", { collection: core, run: await publishIntake(store) });
  for (const [method, handle, record] of [
    [curate.publishPolicy, core.decide, set.policy],
    [curate.submit, core.submit, set.candidate],
    [curate.determine, core.determine, set.determination],
    [ops.decide, core.decide, set.decision],
  ]) {
    const result = await method(handle.actor, handle.grant, { operationRef: record.recordType, record });
    assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  }
  const result = await createArchiveService(options).exportArchive(actor, grant);
  assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  return { ...set, archive: result.archive };
}

export function register(open, label = open.name) {
  test(label + " filtered admission pages and linked history survive archive export", async t => {
    const store = await open(t);
    const { decision, archives: [core, registry], archive } = await populate(store);
    await mkdir(scratch, { recursive: true });
    const dir = await mkdtemp(join(scratch, "paging-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeArchiveDir(dir, archive, "records");
    const inspect = (...args) => execFileSync(process.execPath,
      [cli, "--archive", dir, "--limit", "1", ...args], { encoding: "utf8" });

    const recordType = "admission-decision";
    const page = await searchAdmission(store, { recordType, limit: 1 });
    assert.deepEqual(page.items.map(item => item.revisionId), [decision.revisionId]);
    assert.ok(page.items[0].sequence > 1);
    assert.equal(page.nextCursor, null);
    const output = inspect("--admission", "--type", recordType);
    assert.ok(output.includes(decision.revisionId));
    assert.doesNotMatch(output, /not in this store/);
    assert.match(inspect("--admission", "--type", "admission-reassessment"), /not in this store/);

    const first = await searchAdmission(store, { limit: 1 });
    assert.equal(first.items.length, 1);
    assert.ok(first.nextCursor);
    const second = await searchAdmission(store, { limit: 1, cursor: first.nextCursor });
    assert.ok(second.items[0].sequence > first.items[0].sequence);

    const id = core.archiveRecordId;
    const links = [];
    let cursor;
    for (const expected of [decision, registry]) {
      const view = await getArchiveRecord(store, id, { limit: 1, cursor });
      assert.deepEqual(view.links.items.map(link => link.revisionId), [expected.revisionId]);
      const args = cursor ? ["--cursor", cursor] : [];
      const report = JSON.parse(inspect("--archive-record", id, "--json", ...args));
      assert.deepEqual(report.view.links, view.links);
      links.push(...view.links.items);
      cursor = report.view.links.nextCursor;
      if (expected === decision) assert.ok(cursor);
    }
    assert.equal(cursor, null);
    assert.deepEqual(links, (await getArchiveRecord(store, id)).links.items);
  });
}
