import assert from "node:assert/strict";
import { test } from "node:test";
import { checkAdmissionDecision } from "../../../dist/admission/gates.js";
import { inspectPrivateAdmissionCoverage } from "../../../dist/persistence/admission-private.js";
import { readAdmissionIntake } from "../../../dist/admission/intake.js";
import { bindIntakeState, claimIntake, intakeClaim } from "../../../dist/persistence/intake-state.js";
import { getArchiveRecord, searchAdmission } from "../../../dist/admission/views.js";
import { createAdmissionCuration } from "../../../dist/persistence/admission-curation.js";
import { createAdmissionOperations } from "../../../dist/persistence/admission-operations.js";
import { AT, collections, decisionSet, id, publishIntake } from "./fixtures.mjs";

async function apply(handler, { actor, grant }, operationRef, record) {
  const result = await handler(actor, grant, { operationRef, record });
  assert.equal(result.status, "succeeded", JSON.stringify({ operationRef, error: result.error }));
  assert.equal(result.replayed, false);
  assert.equal(result.receipt.actorId, actor.id);
  return result.receipt;
}

async function setup(store, outcome, { withoutIntake, missingLast, replacement, prepare } = {}) {
  const { core, authorizer } = collections();
  const options = { store, authorizer, clock: () => AT };
  const curation = createAdmissionCuration(options);
  const ops = createAdmissionOperations(options);
  const run = withoutIntake ? undefined : await publishIntake(store, { missingLast });
  const set = decisionSet(outcome, { collection: core, run, replacement, withoutIntake: !run });
  prepare?.(set);
  await apply(curation.publishPolicy, core.decide, "policy", set.policy);
  await apply(curation.submit, core.submit, "submit", set.candidate);
  if (set.determination) await apply(curation.determine, core.determine, "access", set.determination);
  return { store, options, ops, core, run, ...set };
}

// These isolated histories fit on one page. Require the exact public set,
// including intake even when the decision does not produce an archive.
async function visible(s, effects = []) {
  const { items, nextCursor } = await searchAdmission(s.store, { asOf: AT });
  assert.equal(nextCursor, null);
  const expected = [s.run?.disposition, s.policy, s.candidate, s.determination, ...effects].filter(Boolean);
  const keys = rows => rows.map(r => [r.recordType, r.revisionId]).sort();
  assert.deepEqual(keys(items), keys(expected));
  if (s.run) {
    assert.deepEqual(await s.run.read(), s.run.facts);
    assert.equal(items.find(i => i.revisionId === s.run.intake.intakeRevisionId).subjectId, s.run.intake.intakeId);
  }
}

async function commit(s, record = s.decision, archives = s.archives) {
  if (archives.length) await checkGate(s);
  const withdrawal = record.disposition.outcome === "withdrawn";
  const ref = record.disposition.outcome;
  const receipt = await apply(withdrawal ? s.ops.withdraw : s.ops.decide,
    withdrawal ? s.core.submit : s.core.decide, ref, record);
  const expected = [record, ...archives];
  const ids = rows => rows.map(r => r.revisionId).sort();
  assert.deepEqual(ids(receipt.revisions), ids(expected));
  await s.store.read(async reader => {
    const ledger = await reader.operation(ref);
    assert.deepEqual(ledger.revisions, receipt.revisions);
    const events = await reader.listEvents(receipt.events.first - 1, 25);
    assert.deepEqual(events.map(e => e.target), receipt.revisions);
    assert.ok(events.every(e => e.operationRef === ref));
    for (const effect of expected) {
      const row = await reader.revision(effect.revisionId);
      assert.equal(row.operationRef, ref);
      assert.deepEqual(row.record, effect);
    }
  });
  await visible(s, [...(record.prior ? [s.prior] : []), ...expected]);
  for (const archive of archives) {
    const view = await getArchiveRecord(s.store, archive.archiveRecordId, { asOf: AT });
    assert.equal(view.revisionId, archive.revisionId);
    assert.equal(view.decision.decisionRevisionId, record.revisionId);
    if (archive.archiveClass === "core") {
      assert.deepEqual(view.intake, { intakeRevisionId: s.run.intake.intakeRevisionId, verified: true });
      assert.equal(view.historicalAccessPin.determinationRevisionId, s.determination.revisionId);
    }
  }
}

// Check the intended gate independently as the operation deliberately
// collapses several different refusals into invalid-record.
async function checkGate(s, reason) {
  const intake = s.candidate.intake && s.run.facts;
  const privateFacts = intake && await s.store.transact(tx =>
    inspectPrivateAdmissionCoverage(tx, intake.operationRef, intake.manifests));
  const result = checkAdmissionDecision({ decision: s.decision, policy: s.policy, candidate: s.candidate,
    intake, privateFacts, access: s.determination, prior: s.prior });
  if (reason) assert.ok(result.refusals?.some(r => r.code === reason), JSON.stringify(result));
  else assert.equal(result.ok, true, JSON.stringify(result));
}

async function refuse(s, reason, codes = ["invalid-record"]) {
  await checkGate(s, reason);
  const before = await s.store.read(reader => reader.counts());
  const { actor, grant } = s.core.decide;
  const result = await s.ops.decide(actor, grant, { operationRef: "refused", record: s.decision });
  assert.ok(codes.includes(result.error?.code), JSON.stringify(result));
  await s.store.read(async reader => {
    assert.deepEqual(await reader.counts(), before);
    assert.equal(await reader.operation("refused"), null);
    for (const record of s.records) assert.equal(await reader.revision(record.revisionId), null);
  });
  await visible(s);
}

function entries(scope) {
  return scope.manifests.flatMap(({ manifestId, manifestRevisionId, entryKeys }) =>
    entryKeys.map(entryKey => ({ manifestId, manifestRevisionId, entryKey })));
}

function pins(run) {
  return run.parts.flatMap(p => p.components.map(c =>
    ({ manifestId: p.manifestId, manifestRevisionId: p.revisionId, entryKey: c.entryKey })));
}

function evidence(description, question) {
  return ({ candidate, decision }) => {
    // External evidence is opaque in Contract 3. Record what it supports
    // and what remains unresolved on the candidate itself.
    candidate.subject.description = description;
    candidate.openQuestions = [question];
    candidate.evidence = [{ kind: "evidence", evidenceId: id("evidence", 77) }];
    decision.evidence = structuredClone(candidate.evidence);
    decision.rationale = question;
  };
}

/** Register against a fresh store per case. open(t) owns backend cleanup. */
export function register(open) {
  test("§41.1 new upload and submission create no decision or archive", async t => {
    const s = await setup(await open(t), "deferred");
    await visible(s);
    assert.deepEqual(await s.store.read(async r => (await r.revision(s.candidate.revisionId)).record.intake),
      s.run.intake);
  });

  test("§41.2 Core pins every part and allowed scope and triggers download automatically", async t => {
    const s = await setup(await open(t), "core");
    const [archive] = s.archives;
    assert.deepEqual(archive.intake, s.run.intake);
    assert.deepEqual(entries(archive.scope), pins(s.run));
    assert.deepEqual(archive.scope, s.determination.scope);
    assert.deepEqual(archive.access, { determinationId: s.determination.determinationId,
      determinationRevisionId: s.determination.revisionId, result: "allowed" });
    assert.deepEqual(archive.publicDownload, { action: "public-download", trigger: "core-admission",
      appliesTo: "admitted-scope-only", furtherApproval: "none" });
    await commit(s);
  });

  for (const withoutIntake of [false, true]) {
    test(withoutIntake ? "§41.8 unavailable historic files enter Registry without intake"
      : "§41.3 Registry claims no files and keeps the intake visible", async t => {
      const s = await setup(await open(t), "registry", { withoutIntake });
      assert.equal("intake" in s.candidate, !withoutIntake);
      const [archive] = s.archives;
      assert.equal(archive.files.retained, false);
      assert.equal(archive.files.state, "unavailable");
      assert.ok(archive.doesNotImply.includes("file-availability"));
      for (const key of ["intake", "access", "publicDownload"]) assert.ok(!(key in archive));
      await commit(s);
    });
  }

  test("§41.4 both creates reciprocal links across distinct scopes", async t => {
    const s = await setup(await open(t), "both");
    const [core, registry] = s.archives;
    assert.notEqual(core.archiveRecordId, registry.archiveRecordId);
    assert.notDeepEqual(core.scope, registry.scope);
    for (const [from, to] of [[core, registry], [registry, core]]) {
      assert.deepEqual(from.links, [{ relation: "dual-representation", archiveClass: to.archiveClass,
        archiveRecord: { archiveRecordId: to.archiveRecordId, archiveRecordRevisionId: to.revisionId } }]);
    }
    await commit(s);
  });

  test("§41.5 public source and high downloads still permit decline", async t => {
    const s = await setup(await open(t), "declined", { prepare: evidence(
      "Public checkpoint with high download counts.", "No historical significance was established.") });
    assert.equal(s.decision.disposition.reconsideration, "permitted");
    await commit(s);
  });

  test("§41.6 publisher disappearance records loss risk without transferring rights", async t => {
    const s = await setup(await open(t), "deferred", { prepare: evidence(
      "Publisher disappeared. The last known copy is at risk.", "Who can authorize download?") });
    s.decision.disposition.openConditions = ["Locate the rights holder."];
    assert.equal(s.decision.disposition.state, "open");
    await visible(s);
    await commit(s);
  });

  test("§41.7 popularity alone leaves significance open", async t => {
    const s = await setup(await open(t), "deferred", { prepare: evidence(
      "Widely downloaded release.", "Is there independent evidence of historical significance?") });
    s.decision.disposition.openConditions = ["Document historical influence."];
    await commit(s);
  });

  test("§41.13 a storage receipt alone proves neither admission nor retrievability", async t => {
    const s = await setup(await open(t), "deferred", { withoutIntake: true, prepare: evidence(
      "Only a provider storage receipt survives.", "Can the files still be retrieved?") });
    s.decision.disposition.openConditions = ["Verify current retrieval independently."];
    await visible(s);
    await commit(s);
  });

  for (const missingLast of [true, false]) {
    test("§41.9 partial accounts for an excluded " + (missingLast ? "missing" : "present") + " entry", async t => {
      const s = await setup(await open(t), "partial", { missingLast });
      const [archive] = s.archives;
      const all = pins(s.run);
      const last = all.pop();
      assert.deepEqual(entries(archive.scope), all);
      assert.deepEqual(archive.coverage, { kind: "partial", permittedBy: "partial",
        exclusions: [{ ...last, clauseKey: "external", reason: "Separately maintained dependency." }] });
      await commit(s);
    });
  }

  test("withdrawal by the submitter affects only the request", async t => {
    const s = await setup(await open(t), "withdrawn");
    assert.equal(s.decision.disposition.effect, "request-only");
    await commit(s);
  });

  for (const replacement of ["deferred", "core"]) {
    test("supersession preserves the prior decline and applies " + replacement, async t => {
      const s = await setup(await open(t), "superseded", { replacement });
      await commit(s, s.prior, []);
      assert.equal(s.decision.prior.relation, "supersedes");
      assert.equal(s.decision.prior.decisionRevisionId, s.prior.revisionId);
      await commit(s);
      assert.deepEqual(await s.store.read(async r => (await r.revision(s.prior.revisionId)).record), s.prior);
    });
  }

  test("Core refuses a candidate without verified intake despite an allowed manifest", async t => {
    const s = await setup(await open(t), "core", { prepare({ candidate }) {
      delete candidate.intake;
    } });
    await refuse(s, "intake-pin");
  });

  test("Core refuses a missing entry included in the allowed scope", async t => {
    await refuse(await setup(await open(t), "core", { missingLast: true }), "manifest-entries");
  });

  test("Core refuses an unaccounted omission even with matching access", async t => {
    const s = await setup(await open(t), "core", { prepare({ decision, determination }) {
      for (const scope of [decision.disposition.core.scope, determination.scope]) {
        scope.manifests[0].entryKeys.pop();
      }
    } });
    await refuse(s, "manifest-entries");
  });

  test("Core refuses an allowance verified for a narrower scope", async t => {
    const s = await setup(await open(t), "core", { prepare({ determination }) {
      determination.scope.manifests[0].entryKeys.pop();
    } });
    await refuse(s, "public-download", ["invalid-record", "stale-revision"]);
  });

  test("partial cannot include a missing file by excluding a different entry", async t => {
    const s = await setup(await open(t), "partial", { missingLast: true, prepare({ decision, determination }) {
      const { core, exclusions: [omitted] } = decision.disposition;
      const first = core.scope.manifests[0];
      const { manifestId, manifestRevisionId, entryKey } = omitted;
      const last = core.scope.manifests.at(-1);
      if (last.manifestRevisionId === manifestRevisionId) last.entryKeys.push(entryKey);
      else core.scope.manifests.push({ manifestId, manifestRevisionId, entryKeys: [entryKey] });
      Object.assign(omitted, { manifestId: first.manifestId, manifestRevisionId: first.manifestRevisionId,
        entryKey: first.entryKeys.pop() });
      determination.scope = structuredClone(core.scope);
    } });
    await refuse(s, "manifest-entries");
  });

  for (const key of ["partial", "external"]) {
    test("partial refuses a criterion substituted for the " + key + " clause", async t => {
      const s = await setup(await open(t), "partial", { prepare({ policy }) {
        policy.clauses.find(c => c.clauseKey === key).kind = "criterion";
      } });
      await refuse(s, "clause-kind");
    });
  }

  for (const fault of ["missing", "corrupt"]) {
    test("Core rechecks a " + fault + " continuation inside the decision transaction", async t => {
      const store = await open(t);
      const s = await setup(store, "core");
      const last = s.run.parts.at(-1).revisionId;
      let intercepted = false;
      // Preserve the intact disposition, receipt, raw lists and all earlier
      // reads. Only readParts' point lookup in the writer sees the fault.
      const damaged = {
        ...store,
        transact: callback => store.transact(tx => {
          const reader = {
            ...tx,
            async revision(revisionId) {
              const row = await tx.revision(revisionId);
              if (revisionId !== last) return row;
              intercepted = true;
              if (fault === "missing") return null;
              const copy = structuredClone(row);
              copy.record.components[0].presence = "missing";
              return copy;
            },
          };
          // Intake bindings are keyed by transaction identity. Forward the
          // operation claim to the real writer. Verification must stop before
          // private evidence or archive appends are attempted.
          return callback(bindIntakeState(reader, {
            writable: true,
            exec: fn => fn({
              async claim(ref) {
                const claim = await intakeClaim(tx, ref);
                return claim && JSON.stringify(claim);
              },
              putClaim: (operationRef, requestDigest, text) =>
                claimIntake(tx, { operationRef, requestDigest, at: JSON.parse(text).claimedAt }),
            }),
          }));
        }),
      };
      await assert.rejects(damaged.transact(tx => readAdmissionIntake(tx, s.run.intake.intakeRevisionId)),
        { code: "incomplete" });
      assert.ok(intercepted);
      intercepted = false;
      const ops = createAdmissionOperations({ ...s.options, store: damaged });
      await refuse({ ...s, ops }, undefined, ["invalid-record", "incomplete"]);
      assert.ok(intercepted, "decision did not read the pinned continuation");
    });
  }
}
