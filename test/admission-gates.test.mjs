import assert from "node:assert/strict";
import test from "node:test";
import { checkAdmissionDecision } from "../dist/admission/gates.js";
import { readAdmissionIntake } from "../dist/admission/intake.js";
import { canonicalIntakeRequest, intakeRequestDigest } from "../dist/intake/identity.js";
import { projectIntake } from "../dist/intake/projection.js";
import { createIntakePublication } from "../dist/intake/publication.js";
import { createAuthorizer } from "../dist/persistence/authz.js";
import { inspectPrivateAdmissionFindings } from "../dist/persistence/admission-private.js";
import { claimIntake } from "../dist/persistence/intake-state.js";
import { canonicalDigest } from "../dist/persistence/jcs.js";
import { createMemoryStore } from "../dist/persistence/memory-store.js";

// Canonical v1 fixtures adapted from admission-records.test.mjs.
const id = (kind, n) => `urn:tessera:${kind}:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rev = (n) => id("revision", n);
const AT = "2026-03-01T10:00:00.000Z";
const DIGEST = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const COLLECTION = id("collection", 1);

const authority = (action, actorId = "curator-1") => ({ actorId, capabilityId: "cap-1", action, basis: "Charter, section 2." });
const PUBLIC = { classification: "public" };
const candidate = { candidateId: id("archive-candidate", 1), candidateRevisionId: rev(1) };
const intake = { intakeId: id("intake", 1), intakeRevisionId: rev(2) };
const manifest = (n = 1) => ({ manifestId: id("manifest", n), manifestRevisionId: rev(100 + n) });
const policyUse = (...clauseKeys) => ({
  policyId: id("admission-policy", 1), policyRevisionId: rev(3), policyVersion: "2026.1",
  clauseKeys: clauseKeys.length ? clauseKeys : ["core.significance"],
});
const evidence = (n = 1) => ({ kind: "evidence", evidenceId: id("evidence", n) });
const access = { determinationId: id("access-determination", 1), determinationRevisionId: rev(4), result: "allowed" };
const publicDownload = {
  action: "public-download", trigger: "core-admission", appliesTo: "admitted-scope-only", furtherApproval: "none",
};
const entries = (entryKeys = ["file-1", "file-2"]) => ({
  kind: "entries", description: "Release files as observed at intake.", manifests: [{ ...manifest(), entryKeys }],
});
const finding = (concern = "incomplete-coverage", n = 1) => ({
  findingId: id("finding", n), findingRevisionId: rev(200 + n), concern, treatment: "Weighed; the finding stands.",
});
const gap = (n = 1) => ({
  findingId: id("finding", n), findingRevisionId: rev(200 + n), clauseKey: "core.incomplete-ok",
  coverage: "incomplete", statement: "Nested archive was not opened.",
});
const exclusion = (entryKey = "file-3", changes = {}) => ({
  ...manifest(), entryKey, clauseKey: "core.exclude-external", reason: "External dependency.", ...changes,
});
const corePin = { archiveRecordId: id("archive-record", 1), archiveRecordRevisionId: rev(5) };
const registryPin = { archiveRecordId: id("archive-record", 2), archiveRecordRevisionId: rev(6) };
const files = { retained: false, state: "unavailable", statement: "Tessera holds no files for this release." };
const registryScope = { description: "Publication history of the 2019 release.", limitations: ["No original file was found."] };

const coreBody = (changes = {}) => ({
  archiveRecord: corePin, intake, scope: entries(), access, publicDownload, incompleteCoverage: [], ...changes,
});
const registryBody = (changes = {}) => ({ archiveRecord: registryPin, scope: registryScope, files, ...changes });
const dispositions = {
  core: () => ({ outcome: "core", core: coreBody() }),
  registry: () => ({ outcome: "registry", registry: registryBody() }),
  both: () => ({ outcome: "both", core: coreBody(), registry: registryBody() }),
  partial: () => ({ outcome: "partial", core: coreBody(), permittedBy: "core.partial-ok", exclusions: [exclusion()] }),
  deferred: () => ({ outcome: "deferred", considered: ["core"], state: "open", openConditions: ["An access determination for the scope."] }),
  declined: () => ({ outcome: "declined", considered: ["core", "historical-registry"], reconsideration: "permitted" }),
};
const PARTIAL_CLAUSES = ["core.partial-ok", "core.exclude-external"];
const prior = (relation, changes = {}) => ({
  decisionId: id("admission-decision", 9), decisionRevisionId: rev(9), relation, reason: "New evidence arrived.", ...changes,
});

const decision = (disposition = dispositions.core(), changes = {}) => {
  const effective = disposition.replacement ?? disposition;
  return {
    schemaVersion: "1", recordType: "admission-decision", decisionId: id("admission-decision", 1), revisionId: rev(10),
    collectionId: COLLECTION, candidate, disposition, scope: "The 2024 release as uploaded.",
    authority: authority("admission.decide"),
    policy: effective.outcome === "partial" ? policyUse(...PARTIAL_CLAUSES) : policyUse(),
    rationale: "Documents an early use of the technique.", evidence: [evidence()], findings: [], uncertainty: [],
    conflicts: [], assessments: [], reviews: [], recusals: [], conditions: [], decidedAt: AT, disclosure: PUBLIC, ...changes,
  };
};
const withdrawn = (changes = {}) => decision(
  { outcome: "withdrawn", considered: ["core"], effect: "request-only" },
  { authority: authority("admission.submit", "submitter-1"), policy: { ...policyUse(), clauseKeys: [] }, evidence: [], ...changes });
const superseded = (outcome, changes = {}) => decision(
  { outcome: "superseded", replacement: dispositions[outcome]() }, { prior: prior("supersedes"), ...changes });

const determination = (result = "allowed", changes = {}) => ({
  schemaVersion: "1", recordType: "access-determination", determinationId: id("access-determination", 1), revisionId: rev(4),
  collectionId: COLLECTION, action: "public-download", scope: entries(), result,
  basis: { grounds: ["rights"], statement: "The publisher's written grant covers these files.", evidence: [evidence()] },
  authority: authority("access.determine", "access-1"),
  conditions: result === "restricted" ? ["Available only after the embargo."] : [],
  findings: [], uncertainty: result === "unknown" ? ["No grant or restriction was found."] : [],
  notDetermined: ["redistribution", "mirroring", "modification", "execution"], determinedAt: AT, disclosure: PUBLIC, ...changes,
});

const policy = (changes = {}) => ({
  schemaVersion: "1", recordType: "admission-policy", policyId: id("admission-policy", 1), revisionId: rev(3),
  collectionId: COLLECTION, policyVersion: "2026.1", title: "Tessera Core admission policy",
  archiveClasses: ["core", "historical-registry"],
  clauses: [
    { clauseKey: "core.significance", kind: "criterion", statement: "Documents a stage of model evolution." },
    { clauseKey: "core.partial-ok", kind: "permits-partial", statement: "A stated part may be admitted." },
  ],
  publishedBy: { actorId: "governance-1", basis: "Charter, section 1." }, effectiveFrom: AT, ...changes,
});
const candidateRecord = (changes = {}) => ({
  schemaVersion: "1", recordType: "archive-candidate", candidateId: candidate.candidateId, revisionId: rev(1),
  collectionId: COLLECTION, proposedClasses: ["core"], subject: { kind: "unresolved", description: "Upload of unknown lineage." },
  proposedScope: "All uploaded files.", submittedBy: authority("admission.submit", "submitter-1"),
  evidence: [], openQuestions: ["Who published it?"], submittedAt: AT, disclosure: PUBLIC, ...changes,
});

function fixture(outcome = "core") {
  const proposed = outcome === "withdrawn" ? withdrawn() : decision(dispositions[outcome]());
  const input = {
    decision: proposed,
    candidate: candidateRecord({ proposedClasses: ["core", "historical-registry"] }),
    policy: policy(),
  };
  input.policy.clauses.push(
    { clauseKey: "core.exclude-external", kind: "excludes-entries", statement: "Exclude external dependencies." },
    { clauseKey: "core.incomplete-ok", kind: "permits-incomplete-coverage", statement: "Allow documented gaps." },
  );
  if (proposed.disposition.core) {
    input.candidate.intake = intake;
    input.intake = {
      ...intake, operationRef: "upload", disposition: "accepted-for-review",
      manifests: [{ ...manifest(), sha256: DIGEST }],
      entries: ["file-1", "file-2"].map(entryKey => ({
        manifestRevisionId: manifest().manifestRevisionId, entryKey, presence: "present",
      })),
      findings: [],
    };
    if (outcome === "partial") input.intake.entries.push({
      manifestRevisionId: manifest().manifestRevisionId, entryKey: "file-3", presence: "missing",
    });
    input.access = determination();
    input.privateFacts = { incompleteCoverage: false, withheldSecurityFindingIds: [] };
  }
  return structuredClone(input);
}

function passes(input) {
  const before = structuredClone(input);
  assert.deepEqual(checkAdmissionDecision(input), { ok: true });
  assert.deepEqual(input, before);
}

function refuses(input, code, clauseKey) {
  const before = structuredClone(input);
  const result = checkAdmissionDecision(input);
  assert.deepEqual(input, before);
  assert.equal(result.ok, false);
  assert.ok(result.refusals.every(r => r.code && r.detail));
  assert.ok(result.refusals.some(r => r.code === code && r.clauseKey === clauseKey), JSON.stringify(result));
  return result;
}

function change(input, mutate) {
  const copy = structuredClone(input);
  mutate(copy);
  return copy;
}

for (const outcome of ["core", "both", "partial"]) {
  test(outcome + " requires the verified intake, private facts and exact current D-08 permission", () => {
    const input = fixture(outcome);
    passes(input);
    refuses(change(input, i => delete i.intake), "intake-pin");
    refuses(change(input, i => delete i.privateFacts), "gate-facts");
    refuses(change(input, i => i.candidate.intake = { ...intake, intakeRevisionId: rev(57) }), "intake-pin");
    refuses(change(input, i => i.intake.intakeId = id("intake", 2)), "intake-pin");
    for (const result of ["restricted", "denied", "unknown"]) {
      refuses({ ...input, access: determination(result) }, "public-download");
    }
    const absent = refuses(change(input, i => delete i.access), "public-download");
    assert.match(absent.refusals[0].detail, /deferred.*declined.*registry/);
    for (const changes of [
      { revisionId: rev(77) }, { determinationId: id("access-determination", 2) },
      { collectionId: id("collection", 2) }, { scope: entries(["file-1"]) },
      { basis: { ...input.access.basis, evidence: [] } },
    ]) refuses({ ...input, access: determination("allowed", changes) }, "public-download");
    passes(change(input, i => {
      i.access.scope.description = "Equivalent scope";
      i.access.scope.manifests[0].entryKeys.reverse();
    }));
    refuses(change(input, i => i.decision.disposition.core.publicDownload.furtherApproval = "required"), "invalid-record");
  });
}

test("policy and candidate pins, collection, class and named clauses are binding", () => {
  const input = fixture();
  for (const changes of [{ policyId: id("admission-policy", 2) }, { revisionId: rev(23) },
    { policyVersion: "2027" }, { collectionId: id("collection", 2) }]) {
    refuses({ ...input, policy: { ...input.policy, ...changes } }, "policy-pin");
  }
  for (const changes of [{ candidateId: id("archive-candidate", 2) }, { revisionId: rev(23) },
    { collectionId: id("collection", 2) }]) {
    refuses({ ...input, candidate: candidateRecord(changes) }, "candidate-pin");
  }
  refuses(change(input, i => i.policy.archiveClasses = ["historical-registry"]), "archive-class");
  refuses(change(input, i => i.decision.policy.clauseKeys.push("unknown")), "unknown-clause", "unknown");
  passes(change(input, i => {
    i.policy.clauses[0].clauseKey = i.decision.policy.clauseKeys[0] = "local";
    i.policy.collectionId = i.candidate.collectionId = i.decision.collectionId = i.access.collectionId = id("collection", 2);
  }));
});

test("manifest omissions, phantom keys, wrong manifests and non-present inclusions refuse", () => {
  for (const outcome of ["core", "both", "partial"]) {
    const input = fixture(outcome);
    for (const presence of ["missing", "unknown", "restricted", "unavailable", "not-inspected"]) {
      refuses(change(input, i => i.intake.entries[0].presence = presence), "manifest-entries");
    }
    refuses(change(input, i => i.intake.entries.pop()), "manifest-entries");
    refuses(change(input, i => i.intake.entries.push({
      manifestRevisionId: rev(101), entryKey: "file-4", presence: "present",
    })), "manifest-entries");
    refuses(change(input, i => i.intake.manifests[0].manifestId = id("manifest", 8)), "manifest-entries");
    refuses(change(input, i => i.intake.entries[0].manifestRevisionId = rev(9)), "manifest-entries");
  }
});

test("partial names a permitting clause and a valid exclusion clause per omitted entry", () => {
  const input = fixture("partial");
  passes(change(input, i => i.intake.entries[2].presence = "present"));
  for (const key of PARTIAL_CLAUSES) {
    refuses(change(input, i => i.policy.clauses.find(c => c.clauseKey === key).kind = "criterion"), "clause-kind", key);
    refuses(change(input, i => i.decision.policy.clauseKeys = PARTIAL_CLAUSES.filter(k => k !== key)), "invalid-record");
  }
  refuses(change(input, i => i.decision.disposition.exclusions = []), "invalid-record");
  refuses(change(input, i => i.decision.disposition.exclusions = [exclusion("file-1")]), "invalid-record");
  refuses(change(input, i => i.decision.disposition.exclusions = [exclusion("file-9")]), "manifest-entries");
});

test("complete intake authenticates primary pin, counts and ordered digest independently of D-08", () => {
  const input = fixture();
  input.intake.manifests.push({ ...manifest(2), sha256: canonicalDigest(["second"]) });
  input.intake.entries[1].manifestRevisionId = rev(102);
  const scope = {
    kind: "complete-intake", description: "All parts", intake, manifest: manifest(), partCount: 2,
    partsDigest: canonicalDigest(input.intake.manifests.map(m => m.sha256)), entryCount: 2,
  };
  input.access.scope = input.decision.disposition.core.scope = scope;
  passes(input);
  for (const patch of [{ manifest: manifest(2) }, { entryCount: 3 }, { partCount: 3, entryCount: 3 },
    { partsDigest: canonicalDigest(input.intake.manifests.map(m => m.sha256).reverse()) }]) {
    refuses(change(input, i => Object.assign(i.access.scope, patch)), "manifest-entries");
  }
  refuses(change(input, i => i.intake.entries[1].presence = "missing"), "manifest-entries");
});

function publish(input, n, kind, incomplete = kind === "incomplete-coverage") {
  input.intake.findings.push({
    findingId: id("finding", n), revisionId: rev(200 + n), manifestRevisionId: rev(101),
    entryKey: "file-1", kind, incomplete,
  });
}

function permitGap(input, n) {
  input.decision.findings.push(finding("incomplete-coverage", n));
  input.decision.disposition.core.incompleteCoverage.push(gap(n));
  if (!input.decision.policy.clauseKeys.includes(gap(n).clauseKey)) input.decision.policy.clauseKeys.push(gap(n).clauseKey);
}

test("each public gap needs an exact citation and a listed allowance, and remains incomplete", () => {
  const input = fixture();
  publish(input, 1, "incomplete-coverage");
  refuses(input, "incomplete-coverage");
  input.privateFacts.incompleteCoverage = true;
  permitGap(input, 1);
  passes(input);
  refuses(change(input, i => i.policy.clauses.at(-1).kind = "procedure"), "clause-kind", gap().clauseKey);
  refuses(change(input, i => i.decision.disposition.core.incompleteCoverage[0].coverage = "complete"), "invalid-record");
  refuses(change(input, i => i.decision.policy.clauseKeys.pop()), "invalid-record");
  refuses(change(input, i => i.intake.findings[0].revisionId = rev(90)), "finding-reference");
  publish(input, 2, "incomplete-coverage");
  refuses(input, "incomplete-coverage");
  permitGap(input, 2);
  passes(input);
});

test("security observations require citation, never a security override", () => {
  const input = fixture();
  publish(input, 1, "observation");
  publish(input, 2, "observation");
  input.decision.findings.push(finding("security", 1));
  refuses(input, "finding-citation");
  input.decision.findings.push(finding("security", 2));
  passes(input);
  refuses(change(input, i => i.decision.findings[0].findingRevisionId = rev(88)), "finding-reference");
  input.intake.findings[0].incomplete = true;
  refuses(input, "incomplete-coverage");
  publish(input, 3, "incomplete-coverage");
  permitGap(input, 3);
  passes(input);
  refuses(change(input, i => i.intake.findings[2].entryKey = "file-2"), "incomplete-coverage");
});

test("withheld security stays private and cannot supply a public gap pin", () => {
  const input = fixture();
  const secret = finding("security", 7);
  input.privateFacts.withheldSecurityFindingIds.push(secret.findingId);
  passes(input);
  const result = refuses(change(input, i => i.decision.findings.push(secret)), "finding-reference");
  assert.ok(!JSON.stringify(result).includes(secret.findingId));
  const leaked = refuses(change(input, i => i.decision.rationale += secret.findingId), "finding-reference");
  assert.ok(!JSON.stringify(leaked).includes(secret.findingId));
  const hidden = change(fixture("registry"), i => i.decision.policy.clauseKeys.push(secret.findingId));
  assert.ok(!JSON.stringify(refuses(hidden, "finding-reference")).includes(secret.findingId));
  input.privateFacts.incompleteCoverage = true;
  refuses(input, "incomplete-coverage");
  refuses(change(input, i => permitGap(i, 7)), "finding-reference");
});

test("Registry is file-free with or without a parallel Core scope", () => {
  for (const outcome of ["registry", "both"]) {
    const input = fixture(outcome);
    passes(input);
    refuses(change(input, i => i.decision.disposition.registry.files.retained = true), "invalid-record");
    refuses(change(input, i => i.decision.disposition.registry.scope.manifests = entries().manifests), "invalid-record");
    refuses(change(input, i => i.policy.archiveClasses = ["core"]), "archive-class");
  }
  refuses(change(fixture("both"), i => i.decision.disposition.registry.archiveRecord = corePin), "invalid-record");
});

test("deferred stays open with conditions, declined allows reconsideration, ambiguous labels refuse", () => {
  passes(fixture("deferred"));
  passes(fixture("declined"));
  refuses(change(fixture("deferred"), i => i.decision.disposition.openConditions = []), "invalid-record");
  refuses(change(fixture("declined"), i => i.decision.disposition.reconsideration = "never"), "invalid-record");
  for (const label of ["accepted", "approved", "rejected"]) {
    refuses(change(fixture("declined"), i => i.decision.disposition.outcome = label), "invalid-record");
  }
});

test("withdrawal belongs to the submitter", () => {
  const input = fixture("withdrawn");
  passes(input);
  refuses(change(input, i => i.decision.authority.actorId = "curator-1"), "submitter");
  refuses(change(input, i => i.decision.authority.action = "admission.decide"), "invalid-record");
});

test("a superseding decision resolves the exact prior and gates the replacement afresh", () => {
  const input = fixture();
  input.decision = superseded("core");
  refuses(input, "prior-pin");
  input.prior = decision(dispositions.declined(), { decisionId: prior().decisionId, revisionId: rev(9) });
  passes(input);
  refuses(change(input, i => delete i.decision.prior), "invalid-record");
  refuses(change(input, i => i.prior.revisionId = rev(88)), "prior-pin");
  refuses(change(input, i => i.prior.candidate = { ...candidate, candidateId: id("archive-candidate", 2) }), "prior-pin");
  refuses(change(input, i => i.prior.collectionId = id("collection", 2)), "prior-pin");
  refuses(change(input, i => delete i.access), "public-download");
  passes({ ...fixture("registry"), decision: superseded("registry"), prior: input.prior });
});

test("verified multipart publication feeds the gate with public observations and incomplete coverage", async t => {
  const store = createMemoryStore();
  t.after(() => store.close());
  const actor = { id: "inspector" };
  const grant = { id: "inspect", actorId: actor.id, recordTypes: "*", actions: ["intake.run"] };
  const request = { path: "inputs", scannerVersion: "scanner-1", policyDigest: canonicalDigest("policy") };
  const identity = { actorId: actor.id, capabilityId: grant.id };
  const requestDigest = intakeRequestDigest(canonicalIntakeRequest("intake.run", identity, request));
  const operationRef = "gate-test";
  const owner = "worker";
  const lease = await store.transact(async tx => {
    await claimIntake(tx, { operationRef, requestDigest, at: AT });
    return claimIntake.lease.acquire(tx, { operationRef, requestDigest, at: AT, owner });
  });
  const files = Array.from({ length: 10 }, (_, i) => ({
    path: "part-" + i, size: i + 1, sha256: canonicalDigest(i), incomplete: i === 9,
    findings: i === 9 ? [{ kind: "security-warning", detail: "Review required" }] : [],
  }));
  const projection = projectIntake({ ...request, operationRef, timestamp: AT, outcome: "observed", files },
    { maxRecordBytes: 2400 });
  const disposition = projection.publicRecords[2];
  assert.equal(disposition.schemaVersion, "2");
  const service = createIntakePublication({ store, authorizer: createAuthorizer([grant]), clock: () => AT });
  const result = await service.publish(actor, grant, { ...request, operationRef, projection, owner, fence: lease.lease.fence });
  assert.equal(result.status, "succeeded");

  await store.transact(async tx => {
    const input = fixture();
    const verified = input.intake = await readAdmissionIntake(tx, disposition.revisionId);
    input.privateFacts = await inspectPrivateAdmissionFindings(tx, verified.operationRef, verified.manifests);
    assert.ok(verified.findings.some(f => f.kind === "incomplete-coverage"));
    const core = input.decision.disposition.core;
    input.candidate.intake = core.intake = { intakeId: verified.intakeId, intakeRevisionId: verified.intakeRevisionId };
    core.scope = input.access.scope = {
      kind: "complete-intake", description: "All parts", intake: core.intake, manifest: disposition.manifest,
      partCount: disposition.partRevisionIds.length, partsDigest: disposition.partsDigest, entryCount: files.length,
    };
    refuses(input, "incomplete-coverage");
    for (const f of verified.findings) {
      const pin = { findingId: f.findingId, findingRevisionId: f.revisionId };
      const incomplete = f.kind === "incomplete-coverage";
      input.decision.findings.push({ ...finding(incomplete ? "incomplete-coverage" : "security"), ...pin });
      if (incomplete) core.incompleteCoverage.push({ ...gap(), ...pin });
    }
    input.decision.policy.clauseKeys.push(gap().clauseKey);
    passes(input);
  });
});
