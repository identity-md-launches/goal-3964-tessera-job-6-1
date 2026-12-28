import assert from "node:assert/strict";
import { test } from "node:test";
import { createAdmissionCuration } from "../../../dist/persistence/admission-curation.js";
import { createAdmissionOperations } from "../../../dist/persistence/admission-operations.js";
import { createAuthorizer } from "../../../dist/persistence/authz.js";
import { AT, candidate, collections, decisionSet, policy, review } from "./fixtures.mjs";

export function register(open, label = open.name) {
  test(label + " §41.16 cited review binds the deciding actor even with empty decision recusals", async t => {
    const store = await open(t);
    const { other, admission, grants } = collections();
    function curator(actorId) {
      const grant = { ...other.decide.grant, actorId, id: actorId + "-grant" };
      grants.push(grant);
      admission.collections[0].curators.push(actorId);
      return { actor: { id: actorId }, grant };
    }
    const replacement = curator("replacement");
    const alternate = curator("alternate");
    const options = { store, authorizer: createAuthorizer(grants, admission), clock: () => AT };
    const curation = createAdmissionCuration(options);
    const ops = createAdmissionOperations(options);
    async function commit(method, handle, operationRef, record) {
      const result = await method(handle.actor, handle.grant, { operationRef, record });
      assert.equal(result.status, "succeeded", JSON.stringify(result));
      assert.deepEqual(result.receipt.revisions.map(row => row.revisionId), [record.revisionId]);
    }

    const context = {
      collection: other, policy: policy({ collection: other }),
      candidate: candidate({ collection: other, withoutIntake: true }),
    };
    await commit(curation.publishPolicy, other.decide, "policy", context.policy);
    await commit(curation.submit, other.submit, "submit", context.candidate);
    const { decision } = decisionSet("declined", context);
    const advisory = review(context, { assessments: [] });
    await commit(curation.review, other.decide, "advisory", advisory);
    const assignment = review({ ...context, serial: 2 }, {
      assessments: [], scope: decision.scope, reviewers: [{ actorId: replacement.actor.id }],
      recordedBy: { actorId: replacement.actor.id, basis: "Collection charter." },
      recusals: [{
        actorId: other.curator, conflict: "Release contributor.", scope: decision.scope,
        replacement: { kind: "designated", actorId: replacement.actor.id, process: "Collection charter." },
      }],
    });
    await commit(curation.review, replacement, "assignment", assignment);
    decision.reviews = [advisory, assignment].map(({ reviewId, revisionId }) => ({
      reviewId, reviewRevisionId: revisionId,
    }));
    assert.deepEqual(decision.recusals, []);
    const recordFor = ({ actor, grant }) => ({
      ...decision, authority: { ...decision.authority, actorId: actor.id, capabilityId: grant.id },
    });
    const before = await store.read(reader => reader.counts());
    for (const handle of [other.decide, alternate]) {
      const operationRef = "refused-" + handle.actor.id;
      const result = await ops.decide(handle.actor, handle.grant, { operationRef, record: recordFor(handle) });
      assert.equal(result.error?.code, "denied", result.status);
      await store.read(async reader => {
        assert.deepEqual(await reader.counts(), before);
        assert.equal(await reader.operation(operationRef), null);
        assert.equal(await reader.revision(decision.revisionId), null);
      });
    }
    const accepted = recordFor(replacement);
    await commit(ops.decide, replacement, "designated", accepted);
    await store.read(async reader => {
      assert.deepEqual((await reader.revision(decision.revisionId)).record, accepted);
      const after = await reader.counts();
      assert.equal(after.events, before.events + 1);
      assert.equal(after.operations, before.operations + 1);
      assert.equal(after.revisions, before.revisions + 1);
    });
  });
}
