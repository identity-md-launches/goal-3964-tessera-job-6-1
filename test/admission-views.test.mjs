import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { getArchiveRecord, searchAdmission } from "../dist/admission/views.js";
import { parseInspectOptions } from "../dist/cli/inspect-options.js";
import {
  createArchiveService, createAuthorizer, createMemoryStore, createOperations, writeArchiveDir,
} from "../dist/persistence/index.js";

const cli = fileURLToPath(new URL("../dist/cli/inspect.js", import.meta.url));
const scratch = fileURLToPath(new URL("./scratch/", import.meta.url));
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(join(scratch, "admission-views-"));
after(() => rm(root, { recursive: true, force: true }));
const emptyDir = join(root, "empty");
const ARCHIVE_RECORD = "urn:tessera:core-archive-record:00000000-0000-4000-8000-000000000001";

// An exported empty ledger: a valid archive with no admission rows.
before(async () => {
  const actor = { id: "editor" };
  const grant = { id: "fixture", actorId: actor.id, recordTypes: "*", actions: ["archive.export"] };
  const store = createMemoryStore();
  try {
    const options = { store, authorizer: createAuthorizer([grant]), clock: () => "2026-03-01T00:00:00.000Z" };
    createOperations(options);
    const exported = await createArchiveService(options).exportArchive(actor, grant);
    assert.equal(exported.status, "succeeded");
    await mkdir(emptyDir);
    await writeArchiveDir(emptyDir, exported.archive, "records");
  } finally {
    await store.close();
  }
});

function run(args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("admission search options parse with paging and the admission types only", () => {
  const parsed = parseInspectOptions(["--archive", "d", "--admission", "--type", "admission-decision",
    "--limit", "5", "--cursor", "seq:3", "--json"]);
  assert.deepEqual(parsed, {
    kind: "inspect", source: { kind: "archive", directory: "d" }, json: true,
    query: { kind: "admission-search", recordType: "admission-decision", limit: 5, cursor: "seq:3" },
  });
  assert.equal(parseInspectOptions(["--postgres", "--admission"]).query.kind, "admission-search");
  for (const args of [
    ["--archive", "d", "--admission", "--type", "model"],
    ["--archive", "d", "--admission", "--subject", "x"],
    ["--archive", "d", "--admission", "--limit", "0"],
    ["--archive", "d", "--admission", "--archive-record", ARCHIVE_RECORD],
    ["--archive", "d", "--admission", "--cursor", "bad\u0001"],
  ]) {
    assert.equal(parseInspectOptions(args).kind, "error", args.join(" "));
  }
});

test("archive record lookups parse by id and reject mixed queries", () => {
  const parsed = parseInspectOptions(["--archive", "d", "--archive-record", ARCHIVE_RECORD, "--limit", "2"]);
  assert.deepEqual(parsed.query, { kind: "archive-record", archiveRecordId: ARCHIVE_RECORD, limit: 2 });
  assert.equal(parseInspectOptions(["--archive", "d", "--archive-record", "not an id"]).kind, "error");
  assert.equal(parseInspectOptions(["--archive", "d", "--archive-record", ARCHIVE_RECORD, "--type", "model"]).kind, "error");
});

test("legacy queries parse unchanged", () => {
  const parsed = parseInspectOptions(["--archive", "d", "--type", "model", "--json"]);
  assert.deepEqual(parsed.query, { kind: "list", recordType: "model", limit: 25 });
  assert.equal(parsed.json, true);
});

test("an empty store has an empty search with freshness and no archive record", async () => {
  const store = createMemoryStore();
  try {
    const page = await searchAdmission(store, { asOf: "2026-03-01T00:00:00.000Z" });
    assert.deepEqual(page.items, []);
    assert.equal(page.nextCursor, null);
    assert.deepEqual(page.freshness, { indexedThrough: 0, asOf: "2026-03-01T00:00:00.000Z" });
    assert.equal(await getArchiveRecord(store, ARCHIVE_RECORD), null);
  } finally {
    await store.close();
  }
});

test("invalid view arguments are refused before reading", async () => {
  const store = createMemoryStore();
  try {
    await assert.rejects(searchAdmission(store, { cursor: "offset:1" }), { code: "invalid-request" });
    await assert.rejects(searchAdmission(store, { limit: 0 }), { code: "invalid-request" });
    await assert.rejects(searchAdmission(store, { recordType: "model" }), { code: "invalid-request" });
    await assert.rejects(searchAdmission(store, { asOf: "not a time" }), { code: "invalid-request" });
    await assert.rejects(getArchiveRecord(store, ""), { code: "invalid-request" });
  } finally {
    await store.close();
  }
});

test("CLI admission search on an exported empty archive: JSON positive control", () => {
  const result = run(["--archive", emptyDir, "--admission", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.kind, "admission-search");
  assert.equal(body.source, "archive");
  assert.equal(body.timeBasis, "source-ledger");
  assert.deepEqual(body.items, []);
  assert.equal(body.nextCursor, null);
  assert.equal(body.freshness.indexedThrough, 0);
  assert.match(body.notice, /public records only/);
});

test("CLI admission search text output: text positive control", () => {
  const result = run(["--archive", emptyDir, "--admission"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^toolId: /m);
  assert.match(result.stdout, /^source: archive$/m);
  assert.match(result.stdout, /^freshness\.indexedThrough: 0$/m);
  assert.match(result.stdout, /^not in this store$/m);
});

test("CLI archive record lookup on an empty archive reports not in this store", () => {
  const text = run(["--archive", emptyDir, "--archive-record", ARCHIVE_RECORD]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /^not in this store$/m);
  const json = run(["--archive", emptyDir, "--archive-record", ARCHIVE_RECORD, "--json"]);
  assert.equal(json.code, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).kind, "archive-record");
  assert.equal(JSON.parse(json.stdout).view, null);
});

test("CLI usage errors exit 4 and keep legacy output shape", () => {
  const result = run(["--archive", emptyDir, "--admission", "--type", "model", "--json"]);
  assert.equal(result.code, 4);
  assert.equal(JSON.parse(result.stdout).reasonCode, "bad-usage");
});
