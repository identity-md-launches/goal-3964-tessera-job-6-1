/**
 * Archive admission records v1 (Contract 3 §28-43): the public, attributable
 * history of how one collection dealt with one candidate.
 *
 * - admission-policy: a collection's criteria as versioned, named clauses.
 * - archive-candidate: a submission. It implies no admission.
 * - admission-assessment, admission-review: advice with evidence and recusals.
 * - admission-decision: one explicit outcome with its consequence.
 * - access-determination: D-08's answer on public download of one exact scope.
 *   It is separate from admission and grants no other right.
 * - admission-reassessment: a request to look again. It changes nothing itself.
 * - core-archive-record, registry-archive-record: what an admitting decision
 *   creates. A Registry record has no member that could claim a file.
 *
 * Decisions, determinations and archive records are immutable. A later one
 * names its predecessor; the earlier one stays as it was. A Core record states
 * access as decided, and current access is the latest determination.
 *
 * All of these records are public. A sealed or restricted Finding has no place
 * in them, so the caller must keep it out of free text as well.
 *
 * Shapes are closed. Inputs are decoded JSON values and are never changed.
 * Validation covers one record only: grants, policy clause kinds, entry
 * existence, finding visibility and links between records are the caller's.
 */
import { readFileSync } from "node:fs";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { ValidationIssue, ValidationResult } from "../index.js";
import { admissionRuleIssues } from "./admission/rules.js";
import type { AdmissionRecord, AdmissionRecordType } from "./admission/types.js";

export type * from "./admission/types.js";
export { effectiveDisposition, sameArtifactScope } from "./admission/rules.js";

export const ADMISSION_RECORD_SCHEMA_VERSION = "1" as const;

type KeyOfRecord<K extends AdmissionRecordType> = Extract<keyof Extract<AdmissionRecord, { recordType: K }>, string>;

/** The property holding each admission record type's subject id. */
export const ADMISSION_SUBJECT_FIELDS = Object.freeze({
  "admission-policy": "policyId",
  "archive-candidate": "candidateId",
  "admission-assessment": "admissionAssessmentId",
  "admission-review": "reviewId",
  "admission-decision": "decisionId",
  "access-determination": "determinationId",
  "admission-reassessment": "reassessmentId",
  "core-archive-record": "archiveRecordId",
  "registry-archive-record": "archiveRecordId",
} as const satisfies { [K in AdmissionRecordType]: KeyOfRecord<K> });

export const ADMISSION_RECORD_TYPES = Object.freeze(Object.keys(ADMISSION_SUBJECT_FIELDS) as AdmissionRecordType[]);

export class AdmissionRecordValidationError extends Error {
  override readonly name = "AdmissionRecordValidationError";

  constructor(readonly errors: readonly ValidationIssue[]) {
    super(`AdmissionRecord: ${errors.map((error) => `${error.path || "<root>"} [${error.keyword}] ${error.message}`).join("; ")}`);
  }
}

const ajv = new Ajv2020({ strict: true, allErrors: true, ownProperties: true });
addFormats.default(ajv, ["date-time"]);
const schemaUrl = new URL("../../../schemas/admission/admission-record.v1.schema.json", import.meta.url);
const validateSchema = ajv.compile<AdmissionRecord>(JSON.parse(readFileSync(schemaUrl, "utf8")));

function schemaIssue(error: ErrorObject): ValidationIssue {
  const { instancePath, schemaPath, keyword, message, params } = error;
  const property: unknown = keyword === "required" ? params.missingProperty
    : keyword === "additionalProperties" ? params.additionalProperty : undefined;
  const suffix = typeof property === "string" ? `/${property.replaceAll("~", "~0").replaceAll("/", "~1")}` : "";
  return {
    path: instancePath + suffix, instancePath, schemaPath, keyword,
    message: message ?? "validation failed", params: structuredClone(params),
  };
}

/** Validate one decoded admission record of any type on its own. */
export function validateAdmissionRecord(value: unknown): ValidationResult<AdmissionRecord> {
  if (!validateSchema(value)) {
    // An "if" error only repeats that the selected branch failed; the branch's own errors say why.
    return { valid: false, errors: (validateSchema.errors ?? []).filter(({ keyword }) => keyword !== "if").map(schemaIssue) };
  }
  const errors = admissionRuleIssues(value);
  return errors.length ? { valid: false, errors } : { valid: true, value, errors: [] };
}

export function parseAdmissionRecord(value: unknown): AdmissionRecord {
  const result = validateAdmissionRecord(value);
  if (!result.valid) throw new AdmissionRecordValidationError(result.errors);
  return result.value;
}
