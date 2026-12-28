import assert from "node:assert/strict";
import { test } from "node:test";
import { readAdmissionCurrent } from "../../../dist/admission/current.js";
import { getArchiveRecord, searchAdmission } from "../../../dist/admission/views.js";
import { admissionHistory } from "../../../dist/persistence/admission-archive.js";
import { createAdmissionCuration } from "../../../dist/persistence/admission-curation.js";
import { createAdmissionOperations } from "../../../dist/persistence/admission-operations.js";
import { createAuthorizer } from "../../../dist/persistence/authz.js";
import { createArchiveService, restoreArchive } from "../../../dist/persistence/export.js";
import { canonicalDigest } from "../../../dist/persistence/jcs.js";
import { AT, collections, decisionSet, determination, openMemory, policy, publishIntake } from "./fixtures.mjs";

function complete(run) {
  return {
    kind: "complete-intake", description: "All uploaded parts.", intake: run.intake,
    manifest: run.disposition.manifest, partsDigest: run.disposition.partsDigest,
    partCount: run.parts.length, entryCount: run.facts.entries.length,
  };
}

// Simulate the pre-repair writer, which accepted the alternate encoding as
// a first determination. Reads must still fail closed on that old ledger.
async function checkLegacy(contents, allowed, change) {
  const { revisions, operations } = structuredClone(contents);
  const row = revisions.find(r => r.revisionId === change.revisionId);
  row.record = change;
  row.sha256 = canonicalDigest(change);
  const state = await readAdmissionCurrent({
    async counts() { return contents.manifest.counts; },
    async listRevisions(after, limit) { return revisions.slice(after, after + limit); },
  });
  for (const scope of [allowed.scope, change.scope]) {
    assert.equal(state.latestAccess(change.collectionId, scope).revisionId, change.revisionId);
  }
  const verify = admissionHistory(revisions);
  for (const op of operations) {
    const batch = revisions.filter(r => r.operationRef === op.operationRef);
    if (op.operationRef === row.operationRef) {
      assert.throws(() => verify(op, batch), { code: "archive-invalid" });
      return;
    }
    verify(op, batch);
  }
  assert.fail("Missing determination operation");
}

export function register(open, label = open.name) {
  for (const first of ["entries", "complete-intake"]) for (const result of ["denied", "restricted"]) {
    test(label + " L1 " + first + " allowance then " + result + " across whole-intake encodings", async t => {
      const store = await open(t);
      const { core, authorizer } = collections();
      const options = { store, authorizer, clock: () => AT };
      const curation = createAdmissionCuration(options);
      const ops = createAdmissionOperations(options);
      const run = await publishIntake(store);
      const published = policy();
      const entries = determination({ run }).scope;
      entries.manifests.reverse();
      for (const part of entries.manifests) part.entryKeys.reverse();
      const [scope, alternate] = first === "entries" ? [entries, complete(run)] : [complete(run), entries];
      const allowed = determination({ scope });
      const initial = decisionSet("core", { run, policy: published, determination: allowed });
      initial.decision.disposition.core.scope = scope;

      async function call(method, handle, record, operationRef, error) {
        const before = await store.read(reader => reader.counts());
        const response = await method(handle.actor, handle.grant, { operationRef, record });
        if (!error) return assert.equal(response.status, "succeeded", JSON.stringify(response));
        assert.equal(response.error?.code, error, JSON.stringify(response));
        await store.read(async reader => {
          assert.deepEqual(await reader.counts(), before);
          assert.equal(await reader.operation(operationRef), null);
          assert.equal(await reader.revision(record.revisionId), null);
        });
      }

      await call(curation.publishPolicy, core.decide, published, "policy");
      await call(curation.submit, core.submit, initial.candidate, "submit");
      await call(curation.determine, core.determine, allowed, "allow");
      await call(ops.decide, core.decide, initial.decision, "admit");
      const archiveId = initial.archives[0].archiveRecordId;
      const unlinked = determination({ scope: alternate, serial: 2, result });
      await call(curation.determine, core.determine, unlinked, "fork", "stale-revision");
      const update = { serial: 2, result, previous: allowed };
      await call(curation.determine, core.determine, determination({ ...update, scope: alternate }),
        "switch", "invalid-record");
      const changed = determination(update);
      await call(curation.determine, core.determine, changed, "change");

      // A narrower allowance is independent even though it shares the primary manifest.
      const subset = determination({ run, partial: true, serial: 3 });
      await call(curation.determine, core.determine, subset, "subset");
      const otherScope = structuredClone(entries);
      const primary = otherScope.manifests.at(-1);
      primary.entryKeys.pop();
      if (!primary.entryKeys.length) otherScope.manifests.pop();
      const other = determination({ scope: otherScope, serial: 5, result: "denied" });
      await call(curation.determine, core.determine, other, "other-subset");
      const next = decisionSet("core", { run, policy: published, serial: 4, determination: allowed });
      await call(curation.submit, core.submit, next.candidate, "submit-next");
      for (const encoding of [scope, alternate]) {
        next.decision.disposition.core.scope = encoding;
        await call(ops.decide, core.decide, next.decision, "stale-" + encoding.kind, "stale-revision");
      }
      assert.equal(await getArchiveRecord(store, next.archives[0].archiveRecordId), null);
      const view = await getArchiveRecord(store, archiveId);
      assert.deepEqual(view.historicalAccessPin, { determinationRevisionId: allowed.revisionId });
      assert.deepEqual(view.latestAccess, { determinationId: changed.determinationId,
        revisionId: changed.revisionId, result });
      const search = await searchAdmission(store, { recordType: "access-determination" });
      assert.deepEqual(search.items.map(r => [r.revisionId, r.current]),
        [[allowed.revisionId, false], [changed.revisionId, true], [subset.revisionId, true], [other.revisionId, true]]);

      const actor = { id: "exporter" };
      const grant = { id: "export", actorId: actor.id, recordTypes: "*", actions: ["archive.export"] };
      const api = createArchiveService({ ...options, authorizer: createAuthorizer([grant]) });
      const exported = await api.exportArchive(actor, grant);
      assert.equal(exported.status, "succeeded", JSON.stringify(exported.error));
      const copy = openMemory(t);
      const contents = await restoreArchive(copy, exported.archive);
      const restored = await getArchiveRecord(copy, archiveId);
      assert.deepEqual(restored.historicalAccessPin, view.historicalAccessPin);
      assert.deepEqual(restored.latestAccess, view.latestAccess);
      await checkLegacy(contents, allowed, unlinked);
    });
  }
}
