import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as admission from "../dist/contracts/canonical/admission.js";

const {
  ADMISSION_RECORD_TYPES, ADMISSION_SUBJECT_FIELDS, AdmissionRecordValidationError,
  effectiveDisposition, parseAdmissionRecord, sameArtifactScope, validateAdmissionRecord,
} = admission;

const schema = JSON.parse(readFileSync(new URL("../schemas/admission/admission-record.v1.schema.json", import.meta.url)));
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
const completeIntake = () => ({
  kind: "complete-intake", description: "All files of the multipart upload.", intake, manifest: manifest(),
  partCount: 3, partsDigest: DIGEST, entryCount: 9000,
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

const link = (relation, archiveClass, archiveRecord) => ({ relation, archiveClass, archiveRecord });
const coreRecord = (outcome = "core", changes = {}) => ({
  schemaVersion: "1", recordType: "core-archive-record", archiveRecordId: corePin.archiveRecordId,
  revisionId: corePin.archiveRecordRevisionId, collectionId: COLLECTION, archiveClass: "core",
  decision: { decisionId: id("admission-decision", 1), decisionRevisionId: rev(10), outcome },
  candidate, policy: outcome === "partial" ? policyUse(...PARTIAL_CLAUSES) : policyUse(),
  subject: { kind: "resolved", modelId: id("model", 1), modelVersionId: id("model-version", 1) },
  intake, scope: entries(),
  coverage: outcome === "partial"
    ? { kind: "partial", permittedBy: "core.partial-ok", exclusions: [exclusion()] } : { kind: "stated-scope" },
  access, publicDownload, incompleteCoverage: [],
  links: outcome === "both" ? [link("dual-representation", "historical-registry", registryPin)] : [],
  doesNotImply: ["rights", "authenticity", "integrity", "safety", "preservation", "retrievability"],
  createdAt: AT, disclosure: PUBLIC, ...changes,
});
const registryRecord = (outcome = "registry", changes = {}) => ({
  schemaVersion: "1", recordType: "registry-archive-record", archiveRecordId: registryPin.archiveRecordId,
  revisionId: registryPin.archiveRecordRevisionId, collectionId: COLLECTION, archiveClass: "historical-registry",
  decision: { decisionId: id("admission-decision", 1), decisionRevisionId: rev(10), outcome },
  candidate, policy: policyUse("registry.significance"), subject: { kind: "unresolved", description: "An unnamed 2019 checkpoint." },
  scope: registryScope, files, links: outcome === "both" ? [link("dual-representation", "core", corePin)] : [],
  doesNotImply: ["file-possession", "file-availability", "rights", "authenticity", "integrity", "safety"],
  createdAt: AT, disclosure: PUBLIC, ...changes,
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
const assessment = (changes = {}) => ({
  schemaVersion: "1", recordType: "admission-assessment", admissionAssessmentId: id("admission-assessment", 1), revisionId: rev(20),
  collectionId: COLLECTION, candidate, policy: policyUse(), considered: ["core"], scope: "The uploaded release.",
  evaluation: {
    kind: "eligibility", outcome: "eligible-core",
    criteria: [{ clauseKey: "core.significance", result: "met", note: "Cited in later work." }],
  },
  assessedBy: { actorId: "assessor-1", basis: "Assigned by the curator." }, rationale: "Meets the baseline.",
  evidence: [evidence()], findings: [], uncertainty: [], assessedAt: AT, disclosure: PUBLIC, ...changes,
});
const recusal = (changes = {}) => ({
  actorId: "curator-2", conflict: "Employed by the publisher.", scope: "This candidate.",
  replacement: { kind: "designated", actorId: "curator-1", process: "Designated under charter section 4." }, ...changes,
});
const review = (changes = {}) => ({
  schemaVersion: "1", recordType: "admission-review", reviewId: id("admission-review", 1), revisionId: rev(30),
  collectionId: COLLECTION, candidate, policy: policyUse(), considered: ["core"], scope: "The uploaded release.",
  reviewers: [{ actorId: "curator-1", disclosedConflict: "Once cited the paper." }],
  recordedBy: { actorId: "clerk-1", basis: "Review secretary." },
  assessments: [{ admissionAssessmentId: id("admission-assessment", 1), admissionAssessmentRevisionId: rev(20) }],
  evidence: [evidence()], findings: [finding("security")], uncertainty: ["Publisher identity is disputed."],
  conflicts: [{ description: "Two accounts claim the release.", evidence: [evidence(1), evidence(2)], effect: "Does not affect the files." }],
  missingInformation: ["Training data."], dissent: ["One reviewer preferred the registry."], recusals: [recusal()],
  conclusion: { recommends: "core", rationale: "Significant and complete." }, conditions: [], reviewedAt: AT, disclosure: PUBLIC, ...changes,
});
const reassessment = (changes = {}) => ({
  schemaVersion: "1", recordType: "admission-reassessment", reassessmentId: id("admission-reassessment", 1), revisionId: rev(40),
  collectionId: COLLECTION, candidate, decision: { decisionId: id("admission-decision", 1), decisionRevisionId: rev(10) },
  trigger: "new-evidence", requestedBy: authority("admission.submit", "submitter-1"), reason: "The files were recovered.",
  evidence: [evidence()], effectOnPriorDecision: "none", openedAt: AT, disclosure: PUBLIC, ...changes,
});

const without = (record, ...path) => {
  const copy = structuredClone(record);
  const last = path.pop();
  delete path.reduce((value, key) => value[key], copy)[last];
  return copy;
};
const put = (record, path, value) => {
  const copy = structuredClone(record);
  const last = path.at(-1);
  path.slice(0, -1).reduce((node, key) => node[key], copy)[last] = value;
  return copy;
};
function accepts(record) {
  const before = JSON.stringify(record);
  const result = validateAdmissionRecord(record);
  assert.deepEqual(result.errors, []);
  assert.equal(result.valid, true);
  assert.equal(result.value, record);
  assert.equal(JSON.stringify(record), before);
}
function rejects(record, path, keyword) {
  const result = validateAdmissionRecord(record);
  assert.equal(result.valid, false, `expected ${path} [${keyword}] to be rejected`);
  assert.ok(result.errors.some((issue) => issue.path === path && issue.keyword === keyword),
    `${path} [${keyword}] not in ${JSON.stringify(result.errors.map((issue) => [issue.path, issue.keyword]))}`);
  assert.ok(result.errors.every((issue) => issue.keyword !== "if"));
}

const VARIANTS = {
  "admission-policy": [policy(), policy({ revisionId: rev(50), previousRevisionId: rev(3), revisionReason: "Annual review.", policyVersion: "2027.1" })],
  "archive-candidate": [
    candidateRecord(),
    candidateRecord({
      revisionId: rev(51), previousRevisionId: rev(1), revisionReason: "Identity resolved.",
      subject: { kind: "resolved", modelId: id("model", 1), releaseAssertionId: id("release-assertion", 1) }, intake,
      discoveredBy: { kind: "process", process: "mirror-watch 1.0" }, significance: ["First of its kind."], lossRisk: ["Host is closing."],
    }),
    candidateRecord({ discoveredBy: { kind: "source", sourceId: id("source", 1) } }),
  ],
  "admission-assessment": [
    assessment(),
    assessment({ evaluation: { kind: "portfolio", contribution: "Fills a gap in 2019 coverage.", redundancy: "None known." } }),
  ],
  "admission-review": [review()],
  "admission-decision": [
    ...Object.values(dispositions).map((make) => decision(make())), withdrawn(), withdrawn({ prior: prior("withdraws") }),
    ...Object.keys(dispositions).map((outcome) => superseded(outcome)),
    decision(dispositions.core(), { prior: prior("reconsiders", { reassessment: { reassessmentId: id("admission-reassessment", 1), reassessmentRevisionId: rev(40) } }) }),
  ],
  "access-determination": [
    ...["allowed", "restricted", "denied", "unknown"].map((result) => determination(result)),
    determination("denied", {
      determinationId: id("access-determination", 2), revisionId: rev(60),
      previousDetermination: { determinationId: id("access-determination", 1), determinationRevisionId: rev(4), reason: "The grant was withdrawn." },
    }),
    determination("allowed", { scope: completeIntake() }),
  ],
  "admission-reassessment": [
    reassessment(),
    reassessment({ trigger: "access-change", access: { determinationId: id("access-determination", 2), determinationRevisionId: rev(60) } }),
  ],
  "core-archive-record": [
    ...["core", "both", "partial"].map((outcome) => coreRecord(outcome)),
    coreRecord("core", { scope: completeIntake(), links: [link("earlier-record", "historical-registry", registryPin)] }),
  ],
  "registry-archive-record": ["registry", "both"].map((outcome) => registryRecord(outcome)),
};

test("accepts every variant unchanged and names each type's subject field", () => {
  assert.deepEqual(Object.keys(VARIANTS).sort(), [...ADMISSION_RECORD_TYPES].sort());
  assert.deepEqual([...schema.properties.recordType.enum].sort(), [...ADMISSION_RECORD_TYPES].sort());
  assert.ok(Object.isFrozen(ADMISSION_SUBJECT_FIELDS));
  for (const [type, records] of Object.entries(VARIANTS)) for (const record of records) {
    accepts(record);
    assert.equal(record.recordType, type);
    assert.match(record[ADMISSION_SUBJECT_FIELDS[type]], /^urn:tessera:/);
    assert.equal(parseAdmissionRecord(record), record);
  }
});

test("the published schema compiles on its own and accepts the same variants", () => {
  assert.equal(schema.$id, "https://github.com/khaed1/Tessera/schemas/admission/admission-record.v1.schema.json");
  const ajv = new Ajv2020({ strict: true, allErrors: true, ownProperties: true });
  addFormats(ajv, ["date-time"]);
  const validate = ajv.compile(schema);
  for (const record of Object.values(VARIANTS).flat()) assert.ok(validate(record), JSON.stringify(validate.errors));
});

test("every object in every variant is closed and every member is required or declared optional", () => {
  const optional = new Set(["previousRevisionId", "revisionReason", "discoveredBy", "intake", "significance", "lossRisk",
    "prior", "previousDetermination", "access", "modelVersionId", "releaseAssertionId", "redundancy", "disclosedConflict", "reassessment"]);
  for (const record of Object.values(VARIANTS).flat()) {
    const visit = (value, path) => {
      if (value === null || typeof value !== "object") return;
      if (!Array.isArray(value)) {
        assert.equal(validateAdmissionRecord(put(record, [...path, "extra"], true)).valid, false, `/${path.join("/")} is open`);
        for (const key of Object.keys(value)) {
          if (!optional.has(key)) {
            assert.equal(validateAdmissionRecord(without(record, ...path, key)).valid, false, `/${[...path, key].join("/")} is not required`);
          }
        }
      }
      for (const [key, child] of Object.entries(value)) visit(child, [...path, key]);
    };
    visit(record, []);
  }
  // Where one of those names is optional in one place only, it stays required in the others.
  rejects(without(coreRecord(), "access"), "/access", "required");
  rejects(without(coreRecord(), "intake"), "/intake", "required");
  rejects(without(decision(), "disposition", "core", "access"), "/disposition/core/access", "required");
  rejects(without(decision(), "disposition", "core", "intake"), "/disposition/core/intake", "required");
});

test("rejects non-records, unknown types, versions, inherited members and malformed ids", () => {
  for (const value of [undefined, null, "approved", 1, [], [decision()]]) rejects(value, "", "type");
  rejects({}, "/recordType", "required");
  rejects(Object.create(decision()), "/recordType", "required");
  rejects(put(decision(), ["recordType"], "admission"), "/recordType", "enum");
  rejects(put(decision(), ["schemaVersion"], "2"), "/schemaVersion", "const");
  for (const [type, [record]] of Object.entries(VARIANTS)) {
    const field = ADMISSION_SUBJECT_FIELDS[type];
    for (const bad of [record[field] + "\n", record[field].toUpperCase(), id("model", 1), record[field].replace("-4000-", "-1000-")]) {
      rejects(put(record, [field], bad), `/${field}`, "pattern");
    }
    rejects(put(record, ["revisionId"], "1"), "/revisionId", "pattern");
    rejects(put(record, ["collectionId"], "tessera-core"), "/collectionId", "pattern");
    rejects(without(record, "collectionId"), "/collectionId", "required");
  }
  assert.throws(() => parseAdmissionRecord({}), (error) =>
    error instanceof AdmissionRecordValidationError && error.errors.length > 0 && /recordType/.test(error.message));
});

test("rejects bare and ambiguous verdicts", () => {
  for (const verdict of ["accepted", "approved", "rejected", "admitted", "pending", "Core", ""]) {
    rejects(decision({ outcome: verdict }), "/disposition/outcome", "enum");
    rejects(superseded("core", { disposition: { outcome: "superseded", replacement: { outcome: verdict } } }),
      "/disposition/replacement/outcome", "enum");
    rejects(put(review(), ["conclusion", "recommends"], verdict), "/conclusion/recommends", "enum");
    assert.equal(validateAdmissionRecord(decision(verdict)).valid, false);
    assert.equal(validateAdmissionRecord({ ...decision(), outcome: verdict }).valid, false);
  }
  for (const outcome of Object.keys(dispositions)) {
    assert.equal(validateAdmissionRecord(decision({ outcome })).valid, false, `${outcome} alone names no consequence`);
  }
});

test("each outcome carries its own consequence and no other", () => {
  const members = { core: coreBody(), registry: registryBody() };
  const allowed = { core: ["core"], registry: ["registry"], both: ["core", "registry"], partial: ["core"], deferred: [], declined: [] };
  for (const [outcome, make] of Object.entries(dispositions)) for (const member of Object.keys(members)) {
    if (allowed[outcome].includes(member)) {
      rejects(decision(without(make(), member)), `/disposition/${member}`, "required");
    } else {
      rejects(decision({ ...make(), [member]: members[member] }), `/disposition/${member}`, "additionalProperties");
    }
  }
  rejects(withdrawn({ disposition: { ...withdrawn().disposition, core: coreBody() } }), "/disposition/core", "additionalProperties");
  rejects(decision({ ...dispositions.deferred(), openConditions: [] }), "/disposition/openConditions", "minItems");
  rejects(decision({ ...dispositions.deferred(), state: "approved" }), "/disposition/state", "const");
  rejects(decision({ ...dispositions.declined(), considered: [] }), "/disposition/considered", "minItems");
  rejects(decision({ ...dispositions.declined(), reconsideration: "barred" }), "/disposition/reconsideration", "const");
});

test("a decision needs authority, policy, rationale and cited evidence", () => {
  for (const name of ["candidate", "scope", "authority", "policy", "rationale", "evidence", "uncertainty", "decidedAt", "conditions", "disclosure"]) {
    rejects(without(decision(), name), `/${name}`, "required");
  }
  rejects(put(decision(), ["rationale"], " \n"), "/rationale", "pattern");
  rejects(put(decision(), ["decidedAt"], "yesterday"), "/decidedAt", "format");
  rejects(put(decision(), ["policy", "clauseKeys"], []), "/policy/clauseKeys", "minItems");
  for (const name of ["policyRevisionId", "policyVersion"]) rejects(without(decision(), "policy", name), `/policy/${name}`, "required");
  rejects(without(decision(), "candidate", "candidateRevisionId"), "/candidate/candidateRevisionId", "required");
  for (const outcome of ["core", "registry", "both", "partial", "declined"]) {
    rejects(decision(dispositions[outcome](), { evidence: [] }), "/evidence", "consistency");
  }
  accepts(decision(dispositions.deferred(), { evidence: [] }));
  accepts(decision(dispositions.core(), { evidence: [], reviews: [{ reviewId: id("admission-review", 1), reviewRevisionId: rev(30) }] }));
});

test("submit, decide and determine never stand in for each other", () => {
  const actions = ["admission.submit", "admission.decide", "access.determine", "records.create", "*"];
  for (const action of actions) {
    if (action !== "admission.decide") for (const outcome of Object.keys(dispositions)) {
      assert.equal(validateAdmissionRecord(decision(dispositions[outcome](), { authority: authority(action) })).valid, false);
      assert.equal(validateAdmissionRecord(superseded(outcome, { authority: authority(action) })).valid, false);
    }
    if (action !== "admission.submit") {
      rejects(withdrawn({ authority: authority(action) }), "/authority/action", "const");
      rejects(candidateRecord({ submittedBy: authority(action) }), "/submittedBy/action", "const");
    }
    if (action !== "access.determine") rejects(determination("allowed", { authority: authority(action) }), "/authority/action", "const");
  }
});

test("a superseding decision cites the prior one and states the new outcome", () => {
  rejects(without(superseded("core"), "prior"), "/prior", "required");
  rejects(without(superseded("core"), "disposition", "replacement"), "/disposition/replacement", "required");
  rejects(superseded("core", { prior: prior("reconsiders") }), "/prior/relation", "enum");
  for (const relation of ["corrects", "reaffirms"]) accepts(superseded("declined", { prior: prior(relation) }));
  // A plain outcome cannot quietly replace another, and a submitter cannot supersede a curator.
  rejects(decision(dispositions.core(), { prior: prior("supersedes") }), "/prior/relation", "const");
  rejects(withdrawn({ prior: prior("supersedes") }), "/prior/relation", "const");
  for (const replacement of [withdrawn().disposition, superseded("core").disposition]) {
    rejects(superseded("core", { disposition: { outcome: "superseded", replacement } }), "/disposition/replacement/outcome", "enum");
  }
  rejects(superseded("core", { prior: prior("supersedes", { decisionId: id("admission-decision", 1) }) }), "/prior/decisionId", "consistency");
  rejects(superseded("core", { prior: prior("supersedes", { decisionRevisionId: rev(10) }) }), "/prior/decisionRevisionId", "consistency");
  rejects(without(superseded("core"), "prior", "decisionRevisionId"), "/prior/decisionRevisionId", "required");
  // Replacement outcomes obey the same rules, at their own path.
  const bad = superseded("core");
  bad.disposition.replacement.core.incompleteCoverage = [gap()];
  rejects(bad, "/disposition/replacement/core/incompleteCoverage/0", "consistency");
  assert.equal(effectiveDisposition(superseded("registry")).outcome, "registry");
  assert.equal(effectiveDisposition(decision()).outcome, "core");
});

test("Core pins an allowed determination, the intake and the consequence without a second approval", () => {
  for (const [make, path] of [[decision, ["disposition", "core"]], [coreRecord, []]]) {
    const at = (...rest) => "/" + [...path, ...rest].join("/");
    for (const result of ["restricted", "denied", "unknown", true]) {
      rejects(put(make(), [...path, "access", "result"], result), at("access", "result"), "const");
    }
    rejects(without(make(), ...path, "access", "determinationRevisionId"), at("access", "determinationRevisionId"), "required");
    rejects(without(make(), ...path, "intake", "intakeRevisionId"), at("intake", "intakeRevisionId"), "required");
    rejects(put(make(), [...path, "publicDownload", "furtherApproval"], "required"), at("publicDownload", "furtherApproval"), "const");
    rejects(put(make(), [...path, "publicDownload", "appliesTo"], "model"), at("publicDownload", "appliesTo"), "const");
  }
  rejects(coreRecord("core", { doesNotImply: [] }), "/doesNotImply", "const");
  rejects(coreRecord("registry"), "/decision/outcome", "enum");
});

test("rejects ambiguous scopes", () => {
  const hosts = [
    [(scope) => determination("allowed", { scope }), "/scope"],
    [(scope) => coreRecord("core", { scope }), "/scope"],
    [(scope) => decision({ outcome: "core", core: coreBody({ scope }) }), "/disposition/core/scope"],
  ];
  for (const [host, at] of hosts) {
    rejects(host("everything"), at, "type");
    rejects(host({ kind: "all", description: "All files." }), `${at}/kind`, "enum");
    rejects(host({ ...entries(), manifests: [] }), `${at}/manifests`, "minItems");
    rejects(host(entries([])), `${at}/manifests/0/entryKeys`, "minItems");
    rejects(host(entries("*")), `${at}/manifests/0/entryKeys`, "type");
    rejects(host(entries(["file-1", "file-1"])), `${at}/manifests/0/entryKeys`, "uniqueItems");
    rejects(host({ ...entries(), description: " " }), `${at}/description`, "pattern");
    rejects(host(without(entries(), "manifests", 0, "manifestRevisionId")), `${at}/manifests/0/manifestRevisionId`, "required");
    const two = (second) => ({ ...entries(), manifests: [{ ...manifest(), entryKeys: ["file-1"] }, { ...second, entryKeys: ["file-2"] }] });
    accepts(host(two(manifest(2))));
    rejects(host(two({ ...manifest(), manifestRevisionId: rev(199) })), `${at}/manifests/1/manifestId`, "consistency");
    rejects(host(two({ ...manifest(), manifestId: id("manifest", 7) })), `${at}/manifests/1/manifestRevisionId`, "consistency");
    accepts(host(completeIntake()));
    rejects(host(without(completeIntake(), "partsDigest")), `${at}/partsDigest`, "required");
    rejects(host({ ...completeIntake(), partCount: 1 }), `${at}/partCount`, "minimum");
    rejects(host({ ...completeIntake(), partCount: 3801 }), `${at}/partCount`, "maximum");
    rejects(host({ ...completeIntake(), entryCount: 2 }), `${at}/entryCount`, "consistency");
  }
  const other = { ...completeIntake(), intake: { intakeId: id("intake", 2), intakeRevisionId: rev(77) } };
  rejects(coreRecord("core", { scope: other }), "/scope/intake", "consistency");
  rejects(decision({ outcome: "core", core: coreBody({ scope: other }) }), "/disposition/core/scope/intake", "consistency");
});

test("compares scopes by exact entries", () => {
  assert.ok(sameArtifactScope(entries(["a", "b"]), { ...entries(["b", "a"]), description: "Other words." }));
  assert.ok(!sameArtifactScope(entries(["a", "b"]), entries(["a"])));
  assert.ok(!sameArtifactScope(entries(["a,b"]), entries(["a", "b"])));
  assert.ok(!sameArtifactScope(entries(), { ...entries(), manifests: [{ ...manifest(2), entryKeys: ["file-1", "file-2"] }] }));
  assert.ok(sameArtifactScope(completeIntake(), completeIntake()));
  assert.ok(!sameArtifactScope(completeIntake(), { ...completeIntake(), entryCount: 9001 }));
  assert.ok(!sameArtifactScope(completeIntake(), entries()));
});

test("partial lists inclusions and exclusions, each by a clause of the pinned policy", () => {
  const cases = [
    [(exclusions, changes) => decision({ ...dispositions.partial(), exclusions }, changes), "/disposition/exclusions", "/disposition/permittedBy"],
    [(exclusions, changes) => coreRecord("partial", { coverage: { kind: "partial", permittedBy: "core.partial-ok", exclusions }, ...changes }),
      "/coverage/exclusions", "/coverage/permittedBy"],
  ];
  for (const [make, at, permit] of cases) {
    accepts(make([exclusion("file-3"), exclusion("file-4"), exclusion("file-1", manifest(2))]));
    rejects(make([]), at, "minItems");
    rejects(make([exclusion("file-1")]), `${at}/0/entryKey`, "consistency");
    rejects(make([exclusion("file-3"), exclusion("file-3")]), `${at}/1/entryKey`, "consistency");
    rejects(make([exclusion("file-3", { clauseKey: "invented" })]), `${at}/0/clauseKey`, "consistency");
    rejects(make([exclusion("file-1", { manifestRevisionId: rev(199) })]), `${at}/0/manifestRevisionId`, "consistency");
    rejects(make([without(exclusion(), "clauseKey")]), `${at}/0/clauseKey`, "required");
    rejects(make([without(exclusion(), "reason")]), `${at}/0/reason`, "required");
    rejects(make([exclusion()], { policy: policyUse("core.exclude-external") }), permit, "consistency");
  }
  rejects(decision({ ...dispositions.partial(), core: coreBody({ scope: completeIntake() }) }), "/disposition/core/scope/kind", "const");
  rejects(coreRecord("partial", { scope: completeIntake() }), "/scope/kind", "consistency");
  rejects(coreRecord("partial", { coverage: { kind: "stated-scope" } }), "/coverage/kind", "consistency");
  rejects(coreRecord("core", { coverage: coreRecord("partial").coverage, policy: policyUse(...PARTIAL_CLAUSES) }), "/coverage/kind", "consistency");
  rejects(coreRecord("core", { coverage: { kind: "complete" } }), "/coverage/kind", "enum");
});

test("incomplete coverage passes only by an explicit clause and stays incomplete", () => {
  const clauses = { policy: policyUse("core.significance", "core.incomplete-ok") };
  const make = (findings, gaps, changes = clauses) =>
    decision({ outcome: "core", core: coreBody({ incompleteCoverage: gaps }) }, { findings, ...changes });
  accepts(make([finding()], [gap()]));
  rejects(make([finding()], []), "/findings/0", "consistency");
  rejects(make([finding(), finding("incomplete-coverage", 2)], [gap()]), "/findings/1", "consistency");
  rejects(make([], [gap()]), "/disposition/core/incompleteCoverage/0", "consistency");
  rejects(make([finding("security")], [gap()]), "/disposition/core/incompleteCoverage/0", "consistency");
  rejects(make([finding()], [gap()], {}), "/disposition/core/incompleteCoverage/0/clauseKey", "consistency");
  rejects(make([finding()], [{ ...gap(), coverage: "complete" }]), "/disposition/core/incompleteCoverage/0/coverage", "const");
  rejects(make([finding(), finding()], [gap()]), "/findings/1/findingId", "consistency");
  // Outcomes without a Core record report the gap and need no clause.
  for (const outcome of ["registry", "deferred", "declined"]) accepts(decision(dispositions[outcome](), { findings: [finding()] }));
  accepts(coreRecord("core", { incompleteCoverage: [gap()], ...clauses }));
  rejects(coreRecord("core", { incompleteCoverage: [gap()] }), "/incompleteCoverage/0/clauseKey", "consistency");
  rejects(coreRecord("core", { incompleteCoverage: [gap(), gap()], ...clauses }), "/incompleteCoverage/1/findingId", "consistency");
});

test("security and integrity findings are cited without blocking", () => {
  for (const concern of ["security", "privacy", "integrity", "authenticity", "other"]) {
    accepts(decision(dispositions.core(), { findings: [finding(concern)] }));
  }
  rejects(decision(dispositions.core(), { findings: [without(finding("security"), "treatment")] }), "/findings/0/treatment", "required");
  rejects(decision(dispositions.core(), { findings: [without(finding("security"), "findingRevisionId")] }), "/findings/0/findingRevisionId", "required");
});

test("both creates two linked records with separate scopes", () => {
  const both = (registry) => decision({ ...dispositions.both(), registry: registryBody(registry) });
  rejects(both({ archiveRecord: corePin }), "/disposition/registry/archiveRecord", "consistency");
  rejects(both({ archiveRecord: { ...registryPin, archiveRecordRevisionId: corePin.archiveRecordRevisionId } }),
    "/disposition/registry/archiveRecord", "consistency");
  rejects(both({ scope: { ...registryScope, description: entries().description } }), "/disposition/registry/scope/description", "consistency");
  for (const [make, single, own, other, otherClass, ownClass] of [
    [coreRecord, "core", corePin, registryPin, "historical-registry", "core"],
    [registryRecord, "registry", registryPin, corePin, "core", "historical-registry"],
  ]) {
    rejects(make("both", { links: [] }), "/links", "consistency");
    rejects(make(single, { links: [link("dual-representation", otherClass, other)] }), "/links", "consistency");
    rejects(make("both", { links: [link("dual-representation", ownClass, other)] }), "/links/0/archiveClass", "consistency");
    rejects(make("both", { links: [link("dual-representation", otherClass, own)] }), "/links/0/archiveRecord", "consistency");
    rejects(make("both", { links: [link("dual-representation", otherClass, other), link("replaces", otherClass, other)] }),
      "/links/1/archiveRecord", "consistency");
  }
});

test("a Registry record cannot claim files", () => {
  for (const [name, value] of Object.entries({ intake, manifest: manifest(), access, publicDownload, coverage: { kind: "stated-scope" } })) {
    rejects({ ...registryRecord(), [name]: value }, `/${name}`, "additionalProperties");
    rejects(decision({ outcome: "registry", registry: registryBody({ [name]: value }) }), `/disposition/registry/${name}`, "additionalProperties");
  }
  rejects(put(registryRecord(), ["files", "retained"], true), "/files/retained", "const");
  rejects(put(registryRecord(), ["files", "state"], "available"), "/files/state", "enum");
  rejects(registryRecord("registry", { scope: entries() }), "/scope/manifests", "additionalProperties");
  rejects(registryRecord("registry", { archiveClass: "core" }), "/archiveClass", "const");
  rejects(registryRecord("registry", { doesNotImply: ["rights"] }), "/doesNotImply", "const");
});

test("an access determination qualifies one exact public download and grants nothing else", () => {
  for (const action of ["download", "redistribution", "mirroring", "modification", "execution", "*"]) {
    rejects(determination("allowed", { action }), "/action", "const");
  }
  for (const result of ["permitted", "yes", "approved", true]) rejects(determination("allowed", { result }), "/result", "enum");
  for (const name of ["action", "scope", "basis", "authority", "notDetermined", "uncertainty", "determinedAt"]) {
    rejects(without(determination(), name), `/${name}`, "required");
  }
  rejects(determination("allowed", { notDetermined: ["redistribution"] }), "/notDetermined", "const");
  // A bare evidence link is no permission, and a statement without evidence allows nothing.
  rejects(determination("allowed", { basis: evidence() }), "/basis/statement", "required");
  rejects(without(determination(), "basis", "statement"), "/basis/statement", "required");
  rejects(put(determination(), ["basis", "evidence"], []), "/basis/evidence", "minItems");
  rejects(put(determination(), ["basis", "grounds"], []), "/basis/grounds", "minItems");
  rejects(put(determination(), ["basis", "grounds"], ["insufficient-evidence"]), "/basis/grounds", "consistency");
  for (const result of ["restricted", "denied", "unknown"]) accepts(put(determination(result), ["basis", "evidence"], []));
  rejects(determination("restricted", { conditions: [] }), "/conditions", "minItems");
  rejects(determination("unknown", { uncertainty: [] }), "/uncertainty", "minItems");
  const previous = { determinationId: id("access-determination", 2), determinationRevisionId: rev(60), reason: "New grant." };
  accepts(determination("allowed", { previousDetermination: previous }));
  rejects(determination("allowed", { previousDetermination: { ...previous, determinationId: id("access-determination", 1) } }),
    "/previousDetermination/determinationId", "consistency");
  rejects(determination("allowed", { previousDetermination: { ...previous, determinationRevisionId: rev(4) } }),
    "/previousDetermination/determinationRevisionId", "consistency");
  rejects(determination("allowed", { previousDetermination: without(previous, "reason") }), "/previousDetermination/reason", "required");
});

test("recusal removes an actor and names an authorized replacement or a reason", () => {
  accepts(decision(dispositions.core(), { recusals: [recusal()] }));
  accepts(decision(dispositions.core(), { recusals: [recusal({ replacement: { kind: "not-required", reason: "One of three reviewers." } })] }));
  rejects(decision(dispositions.core(), { recusals: [recusal({ actorId: "curator-1", replacement: { kind: "designated", actorId: "curator-3", process: "Charter." } })] }),
    "/authority/actorId", "consistency");
  rejects(decision(dispositions.core(), { recusals: [recusal({ replacement: { kind: "designated", actorId: "curator-2", process: "Charter." } })] }),
    "/recusals/0/replacement/actorId", "consistency");
  rejects(decision(dispositions.core(), { recusals: [recusal(), recusal()] }), "/recusals/1/actorId", "consistency");
  rejects(decision(dispositions.core(), { recusals: [recusal({ replacement: { kind: "designated", actorId: "curator-1" } })] }),
    "/recusals/0/replacement/process", "required");
  const pending = { recusals: [recusal({ replacement: { kind: "pending" } })] };
  for (const outcome of ["core", "registry", "both", "partial", "declined"]) {
    rejects(decision(dispositions[outcome](), pending), "/recusals/0/replacement/kind", "consistency");
  }
  accepts(decision(dispositions.deferred(), pending));
  accepts(review(pending));
  rejects(review({ reviewers: [{ actorId: "curator-2" }] }), "/reviewers/0/actorId", "consistency");
  rejects(review({ reviewers: [{ actorId: "a" }, { actorId: "a" }] }), "/reviewers/1/actorId", "consistency");
});

test("conflicting evidence keeps both sides and a stated uncertainty", () => {
  const { conflicts } = review();
  accepts(decision(dispositions.core(), { conflicts, uncertainty: ["Authorship is disputed."] }));
  rejects(decision(dispositions.core(), { conflicts }), "/uncertainty", "consistency");
  rejects(review({ uncertainty: [] }), "/uncertainty", "consistency");
  rejects(review({ conflicts: [{ ...conflicts[0], evidence: [evidence()] }] }), "/conflicts/0/evidence", "minItems");
  rejects(review({ conflicts: [{ ...conflicts[0], evidence: [evidence(), evidence()] }] }), "/conflicts/0/evidence", "uniqueItems");
});

test("assessments never turn an unknown into a positive assumption and carry no score", () => {
  const unknown = put(assessment(), ["evaluation", "criteria", 0, "result"], "unknown");
  rejects(unknown, "/uncertainty", "consistency");
  accepts({ ...unknown, uncertainty: ["Significance rests on one source."] });
  rejects(put(assessment(), ["evaluation", "criteria", 0, "clauseKey"], "invented"), "/evaluation/criteria/0/clauseKey", "consistency");
  const [criterion] = assessment().evaluation.criteria;
  rejects(put(assessment(), ["evaluation", "criteria"], [criterion, criterion]), "/evaluation/criteria/1/clauseKey", "consistency");
  rejects(put(assessment(), ["evaluation"], { kind: "portfolio", contribution: "Fills a gap.", score: 9 }), "/evaluation/score", "additionalProperties");
  rejects(put(assessment(), ["evaluation", "outcome"], "approved"), "/evaluation/outcome", "enum");
});

test("policy is versioned data with uniquely named clauses", () => {
  const [clause] = policy().clauses;
  rejects(policy({ clauses: [] }), "/clauses", "minItems");
  rejects(policy({ clauses: [clause, clause] }), "/clauses/1/clauseKey", "consistency");
  rejects(policy({ clauses: [without(clause, "clauseKey")] }), "/clauses/0/clauseKey", "required");
  rejects(policy({ clauses: [{ ...clause, kind: "override" }] }), "/clauses/0/kind", "enum");
  rejects(policy({ archiveClasses: ["registry"] }), "/archiveClasses/0", "enum");
  for (const make of [policy, candidateRecord]) {
    const { revisionId } = make();
    rejects(make({ previousRevisionId: revisionId, revisionReason: "Same." }), "/previousRevisionId", "consistency");
    rejects(make({ previousRevisionId: rev(99) }), "", "dependentRequired");
    rejects(make({ revisionReason: "No predecessor." }), "", "dependentRequired");
  }
});

test("immutable records take no predecessor revision", () => {
  for (const record of [decision(), determination(), coreRecord(), registryRecord(), review(), assessment(), reassessment()]) {
    rejects({ ...record, previousRevisionId: rev(99) }, "/previousRevisionId", "additionalProperties");
  }
});

test("a reassessment points at a decision and changes nothing itself", () => {
  rejects(without(reassessment(), "decision"), "/decision", "required");
  rejects(reassessment({ effectOnPriorDecision: "suspended" }), "/effectOnPriorDecision", "const");
  rejects(reassessment({ trigger: "access-change" }), "/access", "required");
  rejects(reassessment({ trigger: "popularity" }), "/trigger", "enum");
});

test("private findings and private classifications have no public shape", () => {
  for (const make of [decision, determination, review, assessment, coreRecord, registryRecord, candidateRecord, reassessment]) {
    for (const classification of ["restricted", "confidential", "personal-sensitive", "unknown"]) {
      rejects({ ...make(), disclosure: { classification } }, "/disclosure/classification", "enum");
    }
    for (const name of ["sealedFindings", "restrictedFindings", "withheldFindingCount"]) {
      rejects({ ...make(), [name]: 1 }, `/${name}`, "additionalProperties");
    }
  }
  for (const extra of ["sealed", "releaseAt", "finding", "conclusion"]) {
    rejects(decision(dispositions.core(), { findings: [{ ...finding("security"), [extra]: "x" }] }), `/findings/0/${extra}`, "additionalProperties");
  }
  // A Finding is cited through findings, where only a published revision fits.
  const reference = { kind: "record", recordType: "finding", recordId: id("finding", 1), revisionId: rev(201) };
  rejects(decision(dispositions.core(), { evidence: [reference] }), "/evidence/0/recordType", "enum");
  accepts(decision(dispositions.core(), {
    evidence: [{ kind: "record", recordType: "completeness-assessment", recordId: id("completeness-assessment", 1), revisionId: rev(70) }],
  }));
});

test("withheld evidence makes the record mixed", () => {
  const withheld = { ...evidence(), withheld: "confidential" };
  const mixed = { disclosure: { classification: "mixed", restrictions: ["One source asked not to be named."] } };
  const basis = { ...determination().basis, evidence: [withheld] };
  const conflicts = [{ description: "Disputed.", evidence: [withheld, evidence(2)], effect: "None." }];
  for (const make of [
    (extra) => decision(dispositions.core(), { evidence: [withheld], ...extra }),
    (extra) => determination("allowed", { basis, ...extra }),
    (extra) => decision(dispositions.core(), { conflicts, uncertainty: ["Disputed."], ...extra }),
  ]) {
    rejects(make({}), "/disclosure/classification", "consistency");
    accepts(make(mixed));
  }
  rejects(decision(dispositions.core(), { evidence: [{ ...evidence(), withheld: "It names a person." }] }), "/evidence/0/withheld", "enum");
  rejects(decision(dispositions.core(), { disclosure: { classification: "mixed" } }), "/disclosure/restrictions", "required");
});

test("handles large scopes and exclusion lists in reasonable time", () => {
  const keys = Array.from({ length: 20000 }, (_, n) => `file-${n + 1}`);
  const started = performance.now();
  accepts(determination("allowed", { scope: entries(keys) }));
  accepts(coreRecord("partial", {
    scope: entries(keys.slice(0, 15000)),
    coverage: { kind: "partial", permittedBy: "core.partial-ok", exclusions: keys.slice(15000).map((key) => exclusion(key)) },
  }));
  assert.ok(performance.now() - started < 5000);
});
