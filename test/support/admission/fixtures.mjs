/**
 * Admission suites (Node test). Only publishIntake writes to the supplied store.
 *
 *   const store = await openMemory(t); // or await openPgliteStore(t), or your PG store
 *   const { core, other, authorizer } = collections();
 *   const run = await publishIntake(store, { public: true, sealed: true });
 *   const set = decisionSet("both", { collection: core, run });
 *   // core.submit, core.decide, core.determine each hold { actor, grant }.
 *   // Use set.policy, set.candidate, set.determination, then set.records
 *   // (decision followed by archives) with the operations under test.
 *
 * Without run, builders make deterministic schema fixtures with synthetic pins.
 * Use a fresh serial for each independent set in one store. For superseded,
 * persist set.prior first. To continue an existing history, reuse its candidate,
 * policy and run with a new serial and prior (the previous decision).
 *
 * Individual builders policy, candidate, assessment, review, determination,
 * decision, coreRecord, registryRecord and reassessment accept (options, changes).
 * options selects linked inputs as in decisionSet, including outcome for archive
 * builders and decision, or decision for reassessment. changes overrides top-level
 * fields before validation. For malformed cases mutate the return value instead.
 * id(kind, n) and rev(n) generate deterministic subject and revision IDs.
 */
import assert from "node:assert/strict";
import { readAdmissionIntake } from "../../../dist/admission/intake.js";
import { parseAdmissionRecord } from "../../../dist/contracts/canonical/admission.js";
import { canonicalIntakeRequest, intakeRequestDigest } from "../../../dist/intake/identity.js";
import { projectIntake } from "../../../dist/intake/projection.js";
import { createIntakePublication } from "../../../dist/intake/publication.js";
import { createAuthorizer } from "../../../dist/persistence/authz.js";
import { claimIntake } from "../../../dist/persistence/intake-state.js";
import { canonicalDigest } from "../../../dist/persistence/jcs.js";
import { createMemoryStore } from "../../../dist/persistence/memory-store.js";
import { openPostgresStore } from "../../../dist/persistence/postgres/index.js";
import { openPglite } from "../persistence/pglite.mjs";

export const AT = "2026-03-01T10:00:00.000Z";
export const RELEASE_AT = "2026-03-06T00:00:00.000Z";
export const OUTCOMES = Object.freeze([
  "core", "registry", "both", "partial", "deferred", "declined", "withdrawn", "superseded",
]);

export function openMemory(t) {
  const store = createMemoryStore();
  t.after(() => store.close());
  return store;
}

export async function openPgliteStore(t) {
  const client = await openPglite();
  try {
    const store = await openPostgresStore({ client, ownsClient: true });
    t.after(() => store.close());
    return store;
  } catch (error) {
    await client.close();
    throw error;
  }
}

export function id(kind, n) {
  assert.ok(Number.isSafeInteger(n) && n >= 0 && n < 1e12);
  return `urn:tessera:${kind}:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}
export const rev = n => id("revision", n);

function collectionHandles(number, curator) {
  const collectionId = id("collection", number);
  function handle(action, actorId) {
    const grant = { id: `grant-${number}-${action}`, actorId, actions: [action], recordTypes: "*", collectionId };
    return { actor: { id: actorId }, grant };
  }
  return {
    number, collectionId, curator,
    submit: handle("admission.submit", "submitter-" + number),
    decide: handle("admission.decide", curator),
    determine: handle("access.determine", curator),
  };
}

/** Fresh trusted configuration and the exact six grant handles registered with it. */
export function collections() {
  const core = collectionHandles(1, "steward");
  const other = collectionHandles(2, "curator-2");
  const admission = {
    tesseraCore: { collectionId: core.collectionId, designatedAuthority: core.curator },
    collections: [{ collectionId: other.collectionId, curators: [other.curator] }],
  };
  const grants = [core, other].flatMap(c => [c.submit.grant, c.decide.grant, c.determine.grant]);
  return { core, other, admission, grants, authorizer: createAuthorizer(grants, admission) };
}

const authority = ({ grant }) => ({
  actorId: grant.actorId, capabilityId: grant.id, action: grant.actions[0], basis: "Collection charter section 2.",
});

/**
 * Publish a real multipart run, then verify every part through admission intake.
 * public, sealed and restricted accept true (default canary) or a detail string.
 * publicGaps and sealedGaps count independent incomplete files. FindingRecord has
 * no disclosure field. Restricted observations use private storage with a later
 * embargo so releasing the ordinary seals at RELEASE_AT leaves them withheld.
 * count sets a minimum file count (at least 13 for multiple parts). missingLast
 * marks the entry omitted by the partial builder as missing in the publication.
 * Use a new operationRef per run. facts is the verified snapshot. After release
 * use { ...run, facts: await run.read() } to build a new decision. readWithheld()
 * returns current private citations for assertions in trusted test code.
 * findings.public, findings.sealed and findings.restricted hold FindingRecords.
 * Private Findings and their IDs are test probes, never public response data.
 */
export async function publishIntake(store, {
  operationRef = "inspection", public: visible = false, sealed = false, restricted = false,
  publicGaps = 0, sealedGaps = 0, count = 13, missingLast = false,
} = {}) {
  for (const n of [publicGaps, sealedGaps, count]) assert.ok(Number.isSafeInteger(n) && n >= 0);
  const actor = { id: "inspector" };
  const grant = { id: "inspect", actorId: actor.id, recordTypes: "*", actions: ["intake.run", "intake.release"] };
  const authorizer = createAuthorizer([grant]);
  const restrictedUntil = "2099-01-01T00:00:00.000Z";
  const request = { path: "inputs", scannerVersion: "scanner-1", policyDigest: canonicalDigest("policy") };
  if (sealed || sealedGaps || restricted) {
    request.embargo = { sealId: "observations", releaseAt: sealed || sealedGaps ? RELEASE_AT : restrictedUntil };
  }
  const files = Array.from({ length: Math.max(count, 13, publicGaps + sealedGaps + 3 + Number(missingLast)) }, (_, i) => ({
    path: `input-${i}.pkl`, size: i + 1, sha256: canonicalDigest(i), findings: [], incomplete: false,
  }));
  // Projection emits one observation per scanner finding and one summary per
  // incomplete file, in input order. Keep public, embargoed and restricted
  // observations on separate entries of the same verified manifest chain.
  const groups = [];
  function seed(group, detail, gaps) {
    if (detail) {
      files[groups.length].findings.push({ kind: "pickle-import",
        detail: detail === true ? group + "-canary-7f3a" : detail });
      groups.push(group);
    }
    for (let i = 0; i < gaps; i++) {
      files[groups.length].incomplete = true;
      groups.push(group);
    }
  }
  seed("public", visible, publicGaps);
  seed("sealed", sealed, sealedGaps);
  seed("restricted", restricted, 0);
  const projection = projectIntake({ ...request, operationRef, timestamp: AT, outcome: "observed", files },
    { maxRecordBytes: 2400 });
  assert.equal(projection.overflow, false);
  const [, first, disposition] = projection.publicRecords;
  const parts = [first, ...(projection.continuations ?? [])];
  assert.ok(parts.length > 1);
  if (missingLast) {
    parts.at(-1).components.at(-1).presence = "missing";
    disposition.partsDigest = canonicalDigest(parts.map(part => canonicalDigest(part)));
  }
  const observations = projection.publicRecords.splice(3);
  assert.equal(observations.length, groups.length);
  const findings = { public: [], sealed: [], restricted: [] };
  observations.forEach((payload, i) => {
    const group = groups[i];
    findings[group].push(payload);
    if (group === "public") projection.publicRecords.push(payload);
    else projection.sealed.push({ payload, releaseAt: group === "sealed" ? RELEASE_AT : restrictedUntil });
  });

  const identity = { actorId: actor.id, capabilityId: grant.id };
  const requestDigest = intakeRequestDigest(canonicalIntakeRequest("intake.run", identity, request));
  const owner = "fixture-worker";
  const lease = await store.transact(async tx => {
    await claimIntake(tx, { operationRef, requestDigest, at: AT });
    return claimIntake.lease.acquire(tx, { operationRef, requestDigest, at: AT, owner });
  });
  const publication = createIntakePublication({ store, authorizer, clock: () => AT });
  const result = await publication.publish(actor, grant, {
    ...request, operationRef, projection, owner, fence: lease.lease.fence,
  });
  assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  const read = () => store.transact(tx => readAdmissionIntake(tx, disposition.revisionId));
  const readWithheld = () => store.transact(tx => claimIntake.admission.withheld(tx, operationRef));
  const facts = await read();
  assert.equal(facts.operationRef, operationRef);
  assert.equal(facts.disposition, "accepted-for-review");
  assert.equal(facts.entries.length, files.length);
  assert.deepEqual(facts.manifests.map(m => m.sha256), parts.map(part => canonicalDigest(part)));
  assert.equal(facts.entries.at(-1).presence, missingLast ? "missing" : "present");
  // Check the persisted partition, including the exact revision and manifest.
  // A successful receipt alone cannot establish that a seal was retained.
  const pins = records => records.map(({ findingId, revisionId, manifest }) =>
    [findingId, revisionId, manifest.manifestRevisionId]).sort();
  assert.deepEqual(facts.findings.map(f => [f.findingId, f.revisionId, f.manifestRevisionId]).sort(),
    pins(findings.public));
  const withheld = await readWithheld();
  assert.deepEqual(withheld.map(f => [f.findingId, f.findingRevisionId, f.manifestRevisionId]).sort(),
    pins([...findings.sealed, ...findings.restricted]));
  assert.equal(withheld.filter(f => f.incomplete).length, sealedGaps);
  assert.equal(facts.findings.filter(f => f.incomplete).length, publicGaps);
  const intake = { intakeId: facts.intakeId, intakeRevisionId: facts.intakeRevisionId };
  return { operationRef, result, actor, grant, authorizer, disposition, parts, findings, facts, intake, read, readWithheld };
}

// Validate independent copies so mutating a pin for a negative test never
// changes the corresponding evidence, decision or reciprocal archive record.
const checked = record => parseAdmissionRecord(structuredClone(record));
const classes = ["core", "historical-registry"];
const decisionPin = d => ({ decisionId: d.decisionId, decisionRevisionId: d.revisionId });
const accessPin = a => ({ determinationId: a.determinationId, determinationRevisionId: a.revisionId });

function context({ collection = collections().core, serial = 1, at = AT } = {}) {
  assert.ok(Number.isSafeInteger(serial) && serial > 0 && serial < 1e8);
  const n = serial * 1000 + collection.number * 100;
  const base = { schemaVersion: "1", collectionId: collection.collectionId };
  const common = { ...base, disclosure: { classification: "public" } };
  const evidence = [{ kind: "evidence", evidenceId: id("evidence", n) }];
  return { collection, at, n, base, common, evidence };
}

/** Single record builders take options, then shallow record overrides. */
export function policy(options, changes = {}) {
  const { base, n, at, collection } = context(options);
  return checked({
    ...base, recordType: "admission-policy", policyId: id("admission-policy", n), revisionId: rev(n + 1),
    policyVersion: "2026.1", title: "Archive admission policy", archiveClasses: classes,
    clauses: [
      { clauseKey: "significance", kind: "criterion", statement: "Documents a stage of model evolution." },
      { clauseKey: "partial", kind: "permits-partial", statement: "An explicitly bounded subset may be admitted." },
      { clauseKey: "external", kind: "excludes-entries", statement: "Omit separately maintained dependencies." },
      { clauseKey: "limited", kind: "permits-incomplete-coverage", statement: "Document each uninspected entry." },
    ],
    publishedBy: { actorId: collection.curator, basis: "Collection charter section 1." }, effectiveFrom: at, ...changes,
  });
}

function scopeOf(run, n, partial) {
  const intake = run?.intake ?? { intakeId: id("intake", n), intakeRevisionId: rev(n + 2) };
  const parts = run?.parts ?? [{ manifestId: id("manifest", n), revisionId: rev(n + 3),
    components: [1, 2, 3].map(i => ({ entryKey: "file-" + i })) }];
  const manifests = parts.map(p => ({ manifestId: p.manifestId, manifestRevisionId: p.revisionId,
    entryKeys: p.components.map(c => c.entryKey) }));
  const exclusions = [];
  if (partial) {
    const last = manifests.at(-1);
    exclusions.push({ manifestId: last.manifestId, manifestRevisionId: last.manifestRevisionId,
      entryKey: last.entryKeys.pop(), clauseKey: "external", reason: "Separately maintained dependency." });
    if (!last.entryKeys.length) manifests.pop();
  }
  const scope = { kind: "entries", description: partial ? "Release without external dependency." : "All uploaded files.",
    manifests };
  return { intake, scope, exclusions };
}

export function candidate(options = {}, changes = {}) {
  const { collection, common, n, at } = context(options);
  const { intake } = scopeOf(options.run, n, false);
  return checked({
    ...common, recordType: "archive-candidate", candidateId: id("archive-candidate", n), revisionId: rev(n + 4),
    proposedClasses: classes, subject: { kind: "unresolved", description: "An early experimental checkpoint." },
    proposedScope: "Release history and any available files.", submittedBy: authority(collection.submit),
    ...(options.withoutIntake ? {} : { intake }), evidence: [], openQuestions: ["Who published it?"],
    submittedAt: at, ...changes,
  });
}

function references(options) {
  const c = options.candidate ?? candidate(options);
  const p = options.policy ?? policy(options);
  return {
    candidate: { candidateId: c.candidateId, candidateRevisionId: c.revisionId },
    policy: { policyId: p.policyId, policyRevisionId: p.revisionId, policyVersion: p.policyVersion,
      clauseKeys: ["significance"] },
  };
}

export function assessment(options = {}, changes = {}) {
  const { common, n, at, evidence, collection } = context(options);
  return checked({
    ...common, ...references(options), recordType: "admission-assessment",
    admissionAssessmentId: id("admission-assessment", n), revisionId: rev(n + 5),
    considered: classes, scope: "The release.", evaluation: { kind: "eligibility", outcome: "eligible-core",
      criteria: [{ clauseKey: "significance", result: "met", note: "Cited in later work." }] },
    assessedBy: { actorId: collection.curator, basis: "Collection charter." }, rationale: "Meets the baseline.",
    evidence, findings: [], uncertainty: [], assessedAt: at, ...changes,
  });
}

export function review(options = {}, changes = {}) {
  const { common, n, at, evidence, collection } = context(options);
  const a = options.assessment ?? assessment(options);
  return checked({
    ...common, ...references(options), recordType: "admission-review", reviewId: id("admission-review", n),
    revisionId: rev(n + 6), considered: classes, scope: "The release.", reviewers: [{ actorId: collection.curator }],
    recordedBy: { actorId: collection.curator, basis: "Collection charter." },
    assessments: [{ admissionAssessmentId: a.admissionAssessmentId, admissionAssessmentRevisionId: a.revisionId }],
    evidence, findings: [], uncertainty: [], conflicts: [], missingInformation: [], dissent: [], recusals: [],
    conclusion: { recommends: "core", rationale: "Significant release." }, conditions: [], reviewedAt: at, ...changes,
  });
}

/** Pass result and optionally previous (a determination) for D-08 history. */
export function determination(options = {}, changes = {}) {
  const { common, collection, at, n, evidence } = context(options);
  const { result = "allowed", previous } = options;
  const scope = options.scope ?? previous?.scope ?? scopeOf(options.run, n, options.partial).scope;
  const statement = {
    allowed: "Written permission covers public download of these files.",
    restricted: "The publisher imposes an embargo.", denied: "The publisher prohibits public download.",
    unknown: "No applicable permission was found.",
  }[result];
  return checked({
    ...common, recordType: "access-determination", determinationId: id("access-determination", n),
    revisionId: rev(n + 7), action: "public-download", scope, result,
    basis: { grounds: [result === "unknown" ? "insufficient-evidence" : "rights"], statement, evidence },
    authority: authority(collection.determine), conditions: result === "restricted" ? ["After the embargo."] : [],
    findings: [], uncertainty: result === "unknown" ? [statement] : [],
    notDetermined: ["redistribution", "mirroring", "modification", "execution"],
    ...(previous ? { previousDetermination: { ...accessPin(previous), reason: "Updated rights evidence." } } : {}),
    determinedAt: at, ...changes,
  });
}

function dispositionFor(outcome, core, registry, exclusions) {
  switch (outcome) {
    case "core": return { outcome, core };
    case "registry": return { outcome, registry };
    case "both": return { outcome, core, registry };
    case "partial": return { outcome, core, permittedBy: "partial", exclusions };
    case "deferred": return { outcome, considered: classes, state: "open", openConditions: ["Identify publisher."] };
    case "declined": return { outcome, considered: classes, reconsideration: "permitted" };
    case "withdrawn": return { outcome, considered: classes, effect: "request-only" };
    default: throw new Error("Unsupported disposition: " + outcome);
  }
}

/**
 * Build a linked set for any OUTCOMES value. Options include collection, run,
 * serial, at, policy, candidate, determination, prior and replacement (defaults
 * to core). Registry alone defaults to no intake unless a run is supplied.
 * Persist prerequisites separately. records contains just the atomic decision
 * and its archives. Only public facts enter these records. Private gap reasons
 * belong in the calling operation's private evidence.
 */
export function decisionSet(outcome = "core", options = {}) {
  const { collection, common, n, at, evidence } = context(options);
  const effective = outcome === "superseded" ? options.replacement ?? "core" : outcome;
  const partial = effective === "partial";
  const { run } = options;
  const p = options.policy ?? policy(options);
  const c = options.candidate ?? candidate({ withoutIntake: effective === "registry" && !run, ...options });
  const refs = references({ policy: p, candidate: c });
  const { intake, scope, exclusions } = scopeOf(run, n, partial);
  const admitsCore = ["core", "both", "partial"].includes(effective);
  const access = admitsCore ? options.determination ?? determination({ ...options, scope }) : undefined;
  if (access) assert.equal(access.result, "allowed", "Core requires an allowed determination");
  const findings = (run?.facts.findings ?? []).map(f => ({
    findingId: f.findingId, findingRevisionId: f.revisionId,
    concern: f.kind === "incomplete-coverage" ? "incomplete-coverage" : "security",
    treatment: "Considered without changing the observation.",
  }));
  const incompleteCoverage = findings.filter(f => f.concern === "incomplete-coverage")
    .map(({ findingId, findingRevisionId }) => ({ findingId, findingRevisionId, clauseKey: "limited",
      coverage: "incomplete", statement: "This entry was not fully inspected." }));
  const archivePin = offset => ({
    archiveRecordId: id("archive-record", n + offset), archiveRecordRevisionId: rev(n + offset),
  });
  const core = access && {
    archiveRecord: archivePin(10), intake, scope, access: { ...accessPin(access), result: access.result },
    publicDownload: { action: "public-download", trigger: "core-admission", appliesTo: "admitted-scope-only",
      furtherApproval: "none" }, incompleteCoverage,
  };
  const registry = {
    archiveRecord: archivePin(11), scope: { description: "Publication history.", limitations: ["Publisher unconfirmed."] },
    files: { retained: false, state: "unavailable", statement: "Registry holds no files." },
  };
  const body = dispositionFor(effective, core, registry, exclusions);
  const withdrawn = outcome === "withdrawn";
  const baseDecision = {
    ...common, ...refs, recordType: "admission-decision", scope: c.proposedScope,
    authority: authority(collection.decide), evidence, findings, uncertainty: [], conflicts: [],
    assessments: [], reviews: [], recusals: [], conditions: [], decidedAt: at,
  };
  const superseding = outcome === "superseded";
  const prior = options.prior ?? (superseding ? checked({
    ...baseDecision, decisionId: id("admission-decision", n + 8), revisionId: rev(n + 8),
    disposition: dispositionFor("declined"), rationale: "Insufficient evidence of significance.",
  }) : undefined);
  if (prior) {
    assert.equal(prior.collectionId, c.collectionId);
    assert.equal(prior.candidate.candidateId, c.candidateId);
  }
  const clauseKeys = withdrawn ? [] : ["significance"];
  if (partial) clauseKeys.push("partial", "external");
  if (body.core && incompleteCoverage.length) clauseKeys.push("limited");
  const decision = checked({
    ...baseDecision, decisionId: id("admission-decision", n + 9), revisionId: rev(n + 9),
    policy: { ...refs.policy, clauseKeys },
    disposition: superseding ? { outcome, replacement: body } : body,
    ...(prior ? { prior: { ...decisionPin(prior), relation: superseding ? "supersedes" : withdrawn ? "withdraws" : "reconsiders",
      reason: "New evidence arrived." } } : {}),
    ...(withdrawn ? { authority: authority(collection.submit), evidence: [], findings: [] } : {}),
    rationale: withdrawn ? "Submitter withdrew the request." : effective === "declined" ? "Significance not established."
      : effective === "deferred" ? "Publisher unknown." : "Documents an early use of the technique.",
  });
  const archive = {
    ...common, candidate: refs.candidate, policy: decision.policy, subject: c.subject,
    decision: { ...decisionPin(decision), outcome: effective }, createdAt: at,
  };
  const links = (archiveClass, archiveRecord) => effective === "both"
    ? [{ relation: "dual-representation", archiveClass, archiveRecord }] : [];
  const archives = [];
  if (body.core) archives.push(checked({
    ...archive, recordType: "core-archive-record", archiveClass: "core",
    archiveRecordId: core.archiveRecord.archiveRecordId, revisionId: core.archiveRecord.archiveRecordRevisionId,
    intake, scope, access: core.access, publicDownload: core.publicDownload, incompleteCoverage,
    coverage: partial ? { kind: "partial", permittedBy: body.permittedBy, exclusions } : { kind: "stated-scope" },
    links: links("historical-registry", registry.archiveRecord),
    doesNotImply: ["rights", "authenticity", "integrity", "safety", "preservation", "retrievability"],
  }));
  if (body.registry) archives.push(checked({
    ...archive, recordType: "registry-archive-record", archiveClass: "historical-registry",
    archiveRecordId: registry.archiveRecord.archiveRecordId, revisionId: registry.archiveRecord.archiveRecordRevisionId,
    scope: registry.scope, files: registry.files, links: links("core", core?.archiveRecord),
    doesNotImply: ["file-possession", "file-availability", "rights", "authenticity", "integrity", "safety"],
  }));
  return { policy: p, candidate: c, determination: access, prior,
    decision, archives, records: [decision, ...archives] };
}

export function decision({ outcome, ...options } = {}, changes = {}) {
  return checked({ ...decisionSet(outcome, options).decision, ...changes });
}

export function coreRecord({ outcome = "core", ...options } = {}, changes = {}) {
  const record = decisionSet(outcome, options).archives.find(a => a.archiveClass === "core");
  assert.ok(record, "Outcome has no Core record");
  return checked({ ...record, ...changes });
}

export function registryRecord({ outcome = "registry", ...options } = {}, changes = {}) {
  const record = decisionSet(outcome, options).archives.find(a => a.archiveClass === "historical-registry");
  assert.ok(record, "Outcome has no Registry record");
  return checked({ ...record, ...changes });
}

export function reassessment(options = {}, changes = {}) {
  const { common, collection, n, evidence, at } = context(options);
  const d = options.decision ?? decision(options);
  return checked({
    ...common, recordType: "admission-reassessment", reassessmentId: id("admission-reassessment", n),
    revisionId: rev(n + 12), candidate: d.candidate, decision: decisionPin(d), trigger: "new-evidence",
    requestedBy: authority(collection.submit), reason: "Additional release notes recovered.",
    evidence, effectOnPriorDecision: "none", openedAt: at, ...changes,
  });
}
