/**
 * Private bridge between admission decisions and the Findings of an intake.
 *
 * A sealed (embargoed) Finding must weigh on a decision without appearing in it.
 * `inspectPrivateAdmissionFindings` gives the gates what they need, and
 * `recordPrivateAdmissionEvidence` keeps the decision's citations of the withheld
 * Findings beside the public records, in the same transaction.
 *
 * All store functions need a live writer transaction. A read snapshot, which is what
 * discovery, inspect and export use, is refused. Nothing here is a public record, and
 * this module is not re-exported by index.ts. Never put a result in a record, receipt,
 * error or log: identities and their number are as private as the content.
 */
import { admissionFinding, type AdmissionFindingContext } from "../admission/intake.js";
import { effectiveDisposition, type AdmissionPolicyRecord, type IncompleteCoverage } from "../contracts/canonical/admission.js";
import { validateFindingRecord } from "../contracts/canonical/index.js";
import { admissionReader } from "./admission-store.js";
import { PersistenceError, type JsonValue, type RevisionId, type StoreTransaction } from "./contracts.js";
import { canonicalDigest, canonicalize } from "./jcs.js";
import { claimIntake, intakeClaim, type WithheldCoverage, type WithheldFinding } from "./intake-state.js";

export function citeSealedFinding(payload: JsonValue, parts?: ReadonlyMap<string, AdmissionFindingContext>): WithheldCoverage {
  try {
    const checked = validateFindingRecord(payload);
    if (checked.valid) {
      const record = checked.value;
      const context = parts?.get(record.manifest.manifestRevisionId);
      if (!parts || context) {
        const { entryKey, incomplete, kind } = admissionFinding(record, context);
        return Object.freeze({
          findingId: record.findingId, findingRevisionId: record.revisionId, ...record.manifest,
          concern: kind === "observation" ? "security" : kind, incomplete, entryKey,
        });
      }
    }
  } catch {
    // Never propagate parser diagnostics containing sealed input.
  }
  throw new PersistenceError("integrity", "stored intake state is not readable");
}

// Closed values and identities. The schema, grants or append port fix them, so
// they carry no prose. A sealed detail such as "core" must not match an enum.
const CLOSED = new Set(["schemaVersion", "recordType", "kind", "action", "withheld", "concern", "classification",
  "trigger", "appliesTo", "furtherApproval", "coverage", "state", "outcome", "considered", "reconsideration",
  "archiveClasses", "proposedClasses", "archiveClass", "result", "recommends", "grounds", "notDetermined", "relation",
  "effectOnPriorDecision", "doesNotImply", "entryKey", "entryKeys", "partsDigest"]);
const IDENTITY = /^(?:urn:tessera:[a-z-]+:[a-f0-9-]{36}|\d{4}-\d\d-\d\dT[\d:.]+Z)$/i;

/** Every string an author can word freely in a record. */
export function publicProse(value: unknown): string[] {
  const texts: string[] = [];
  const open: { readonly value: unknown; readonly key?: string }[] = [{ value }];
  for (let next = open.pop(); next; next = open.pop()) {
    const { value: item, key } = next;
    if (typeof item === "string") {
      if (!(key !== undefined && CLOSED.has(key)) && !IDENTITY.test(item)) texts.push(item);
    } else if (Array.isArray(item)) {
      for (const child of item) open.push({ value: child, key });
    } else if (item !== null && typeof item === "object") {
      for (const [name, child] of Object.entries(item)) open.push({ value: child, key: name });
    }
  }
  return texts;
}

// Compare words, so case, spacing, punctuation, JSON quoting, compatibility
// forms and invisible characters do not hide a copy.
const wordsOf = (text: string): string[] =>
  text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
/** A shorter text must match on word boundaries: "os" is not a copy inside "those". */
const DISTINCT = 12;
/** An excerpt of this many consecutive words is a copy even when the whole detail is not repeated. */
const RUN = 6;

function* runs(words: readonly string[]): Generator<string> {
  for (let i = 0; i + RUN <= words.length; i++) yield words.slice(i, i + RUN).join(" ");
}

/** The texts of a scanner detail that are private in themselves. */
function detailTexts(detail: string): string[] {
  const texts = [detail, JSON.stringify(detail)];
  try {
    const parsed: unknown = JSON.parse(detail);
    if (parsed !== null && typeof parsed === "object") {
      const { module, name, detail: nested } = parsed as Record<string, unknown>;
      // A pickle import is read as "module.name", never as its JSON.
      if (typeof module === "string" && typeof name === "string") texts.push(`${module}.${name}`);
      // Each level was quoted as a JSON string, so nesting is bounded by its length.
      if (typeof nested === "string") texts.push(...detailTexts(nested));
    }
  } catch {
    // Not JSON. The text itself is already listed.
  }
  return texts;
}

const REPORTED = "Scanner reported ";
/** Fixed sentences of the projection. The same words appear in public Findings. */
const FIXED = /^(?:Scanner reported incomplete coverage of this file\.|Persistence limits exceeded\. File observations omitted\.|Inspection rejected with code [a-z0-9/-]+\.(?: Scanner findings omitted\.)?|No completed file measurements were reported\.)$/;

function sealedTexts(payload: JsonValue): string[] {
  const checked = validateFindingRecord(payload);
  // Older seals may hold any JSON. Protect all their wording.
  if (!checked.valid) return publicProse(payload);
  const { result } = checked.value.finding;
  if (result.kind !== "assessment" || FIXED.test(result.conclusion)) return [];
  if (result.conclusion.startsWith(REPORTED)) {
    try {
      const fact: unknown = JSON.parse(result.conclusion.slice(REPORTED.length));
      const detail = (fact as { detail?: unknown } | null)?.detail;
      if (typeof detail === "string") return detailTexts(detail);
    } catch {
      // Not the projection's envelope. Compare the whole conclusion.
    }
  }
  return [result.conclusion];
}

/**
 * Bound by each store as the only reader of sealed payloads for this check. The
 * result says only whether the public texts repeat one: its whole text, an excerpt
 * of six consecutive words, or a distinctive value such as a token or digest.
 */
export function repeatsSealedText(publicText: readonly string[]): (payload: JsonValue) => boolean {
  const texts = publicText.map(wordsOf);
  // U+0000 is never part of a word, so nothing matches across two texts.
  const spaced = texts.map(words => ` ${words.join(" ")} `).join("\0");
  const compact = texts.map(words => words.join("")).join("\0");
  const excerpts = new Set<string>();
  for (const words of texts) for (const run of runs(words)) excerpts.add(run);
  const contains = (words: readonly string[]): boolean => {
    const joined = words.join("");
    return joined.length >= DISTINCT ? compact.includes(joined) : joined !== "" && spaced.includes(` ${words.join(" ")} `);
  };
  return payload => sealedTexts(payload).some(text => {
    const words = wordsOf(text);
    if (contains(words)) return true;
    for (const run of runs(words)) if (excerpts.has(run)) return true;
    return text.split(/[\s"'`,;:=(){}[\]<>\\]+/).some(value => {
      const parts = wordsOf(value);
      return parts.join("").length >= DISTINCT && /\p{N}/u.test(value) && contains(parts);
    });
  });
}

export interface AdmissionManifestPin {
  readonly manifestId: string;
  readonly manifestRevisionId: string;
}

export interface PrivateFindingGateFacts {
  /** Absent only on legacy inputs. A public archive cannot establish an empty seal set. */
  readonly evidenceStatus?: "verified" | "unknown";
  readonly intakeOperationRef?: string;
  readonly sealedGaps?: readonly WithheldCoverage[];
  readonly sealedObservations?: readonly WithheldCoverage[];
  /** True when a public or still sealed Finding of the intake reports incomplete coverage. */
  readonly incompleteCoverage: boolean;
  /**
   * Findings still sealed, other than coverage summaries, ordered by id. A Finding
   * leaves this list in the transaction that publishes it, and is then cited publicly.
   */
  readonly withheldSecurityFindingIds: readonly string[];
}

/** What a decision weighed but could not cite publicly. */
export interface PrivateAdmissionEvidence {
  readonly decisionId: string;
  readonly decisionRevisionId: string;
  readonly intakeOperationRef: string;
  /** Every Finding withheld when the decision was made, ordered by id. May be empty. */
  readonly findings: readonly WithheldFinding[];
  readonly privateIncompleteCoverage?: readonly IncompleteCoverage[];
  readonly evidenceStatus?: "unknown";
}

const INCOMPLETE = "Inspection was incomplete. Other observations may be missing.";
const PAGE = 10_000;

const inconsistent = (): PersistenceError => new PersistenceError("integrity", "The intake projection is inconsistent");
const invalid = (message: string): PersistenceError => new PersistenceError("invalid-request", message);

function pinMap(manifestPins: readonly AdmissionManifestPin[]): Map<string, string> {
  const pins = new Map<string, string>();
  if (!Array.isArray(manifestPins) || manifestPins.length < 1) throw invalid("Invalid manifest pins");
  for (const pin of manifestPins as readonly AdmissionManifestPin[]) {
    if (typeof pin?.manifestId !== "string" || typeof pin.manifestRevisionId !== "string" || pins.has(pin.manifestId)) {
      throw invalid("Invalid manifest pins");
    }
    pins.set(pin.manifestId, pin.manifestRevisionId);
  }
  return pins;
}

// readAdmissionIntake has verified the public operation. Only a matching
// settlement establishes that this store also participated in publication.
async function localParts(tx: StoreTransaction, operationRef: string, pins: ReadonlyMap<string, string>) {
  const claim = await intakeClaim(tx, operationRef);
  if (!claim?.settledAt || !claim.receiptDigest) return undefined;
  const entry = await tx.operation(operationRef);
  if (!entry || claim.operationRef !== operationRef) throw inconsistent();
  const { sequence: _, ...receipt } = entry;
  const target = receipt.revisions.find(r => r.recordType === "intake-disposition");
  if (!target || canonicalDigest(receipt) !== claim.receiptDigest) throw inconsistent();
  const disposition = (await tx.revision(target.revisionId))?.record;
  if (disposition?.recordType !== "intake-disposition") throw inconsistent();
  const revisions = disposition.schemaVersion === "2" ? disposition.partRevisionIds :
    [disposition.manifest.manifestRevisionId];
  if (!revisions || revisions.length !== pins.size) throw inconsistent();
  const manifests = [];
  for (const revision of revisions) {
    const part = (await tx.revision(revision))?.record;
    if (part?.recordType !== "package-manifest" || pins.get(part.manifestId) !== revision) throw inconsistent();
    manifests.push(part);
  }
  const total = manifests.reduce((sum, part) => sum + part.components.length, 0);
  return new Map<string, AdmissionFindingContext>(manifests.map(part => [part.revisionId, {
    part, scanner: disposition.scannerVersion, total, components: new Map(part.components.map(c => [c.entryKey, c])),
  }]));
}

async function withheld(tx: StoreTransaction, operationRef: string, pins: ReadonlyMap<string, string>) {
  const parts = await localParts(tx, operationRef, pins);
  const sealed = await claimIntake.admission.withheldCoverage(tx, operationRef, parts);
  if (sealed.some(f => pins.get(f.manifestId) !== f.manifestRevisionId)) throw inconsistent();
  return { sealed, evidenceStatus: parts ? "verified" : "unknown" } as const;
}

/**
 * Call in the writer transaction that appends the decision, after readParts verified
 * every pin of the intake `operationRef`. Returns gate facts only, never a payload.
 */
export async function inspectPrivateAdmissionCoverage(
  tx: StoreTransaction,
  operationRef: string,
  manifestPins: readonly AdmissionManifestPin[],
): Promise<Required<PrivateFindingGateFacts>> {
  const pins = pinMap(manifestPins);
  const { sealed, evidenceStatus } = await withheld(tx, operationRef, pins);
  let incompleteCoverage = sealed.some(f => f.incomplete);
  // A released Finding was published by the release's own operation, so match the pins too.
  for (let after = 0; ;) {
    const page = await tx.listRevisions(after, PAGE);
    for (const { record, operationRef: publishedBy } of page) {
      if (record.recordType !== "finding") continue;
      const pinned = pins.get(record.manifest.manifestId) === record.manifest.manifestRevisionId;
      if (!pinned && publishedBy === operationRef) throw inconsistent();
      if (pinned && record.finding.limitations.includes(INCOMPLETE)) incompleteCoverage = true;
    }
    if (page.length < PAGE) break;
    after = page[page.length - 1].sequence;
  }
  return Object.freeze({
    evidenceStatus, intakeOperationRef: operationRef, incompleteCoverage,
    sealedGaps: Object.freeze(sealed.filter(f => f.concern === "incomplete-coverage")),
    sealedObservations: Object.freeze(sealed.filter(f => f.concern === "security")),
    withheldSecurityFindingIds: Object.freeze(sealed.filter(f => f.concern === "security").map(f => f.findingId)),
  });
}

/** Keep the original two enumerable fields for legacy callers. Pass the
 * original object to the gate. New writers should use inspectPrivateAdmissionCoverage. */
export async function inspectPrivateAdmissionFindings(
  tx: StoreTransaction, operationRef: string, manifestPins: readonly AdmissionManifestPin[],
): Promise<PrivateFindingGateFacts> {
  const facts = await inspectPrivateAdmissionCoverage(tx, operationRef, manifestPins);
  const { incompleteCoverage, withheldSecurityFindingIds } = facts;
  return Object.freeze(Object.defineProperties({ incompleteCoverage, withheldSecurityFindingIds }, {
    ...(facts.evidenceStatus === "unknown" ? { evidenceStatus: { value: "unknown" } } : {}),
    intakeOperationRef: { value: operationRef },
    sealedGaps: { value: facts.sealedGaps },
    sealedObservations: { value: facts.sealedObservations },
  }));
}

/** No private clause, statement, pin or cardinality belongs in a refusal. */
export function matchesPrivateCoverage(
  policy: AdmissionPolicyRecord, gaps: readonly WithheldFinding[], exceptions: readonly IncompleteCoverage[],
): boolean {
  if (!Array.isArray(exceptions) || exceptions.length !== gaps.length) return false;
  if (!gaps.length) return true;
  const remaining = new Map(gaps.map(g => [g.findingId, g.findingRevisionId]));
  const permits = new Set(policy.clauses.filter(c => c.kind === "permits-incomplete-coverage").map(c => c.clauseKey));
  for (const item of exceptions) {
    if (!item || Object.keys(item).length !== 5 || item.coverage !== "incomplete" ||
        typeof item.statement !== "string" || !item.statement.trim() || !permits.has(item.clauseKey) ||
        remaining.get(item.findingId) !== item.findingRevisionId || !remaining.delete(item.findingId)) return false;
  }
  return remaining.size === 0;
}

/**
 * Records privately every Finding of the intake that was withheld from the decision.
 * Call after appendAdmissionRecords and before appendOperation, on the same
 * transaction, for each decision that pins an intake directly or through its candidate.
 *
 * It commits or rolls back with the decision, and a failure fails the transaction even
 * when the caller catches it. A decision already in the ledger cannot gain evidence.
 * Resolves to nothing, so a receipt cannot disclose that anything was withheld.
 */
export async function recordPrivateAdmissionEvidence(
  tx: StoreTransaction,
  decisionRevisionId: RevisionId,
  operationRef: string,
  manifestPins: readonly AdmissionManifestPin[],
  privateIncompleteCoverage: readonly IncompleteCoverage[] = [],
): Promise<void> {
  return claimIntake.admission.required(tx, async () => {
    const pins = pinMap(manifestPins);
    const reader = admissionReader(tx);
    const row = await reader.revision(decisionRevisionId);
    if (row?.record.recordType !== "admission-decision" || await tx.operation(row.operationRef) !== null) {
      throw invalid("Private evidence needs a decision of this transaction");
    }
    const decision = row.record;
    const disposition = effectiveDisposition(decision);
    const candidate = (await reader.revision(decision.candidate.candidateRevisionId))?.record;
    const intake = "core" in disposition ? disposition.core.intake
      : candidate?.recordType === "archive-candidate" ? candidate.intake : undefined;
    const pinned = intake && await reader.revision(intake.intakeRevisionId);
    if (pinned?.recordType !== "intake-disposition" || pinned.operationRef !== operationRef) {
      throw invalid("The decision does not pin this intake");
    }
    const { sealed: held, evidenceStatus: status } = await withheld(tx, operationRef, pins);
    const policy = (await reader.revision(decision.policy.policyRevisionId))?.record;
    const gaps = "core" in disposition ? held.filter(f => f.concern === "incomplete-coverage") : [];
    if (policy?.recordType !== "admission-policy" || ("core" in disposition && status !== "verified") ||
        !matchesPrivateCoverage(policy, gaps, privateIncompleteCoverage)) {
      throw invalid("Invalid admission coverage evidence");
    }
    const evidence: PrivateAdmissionEvidence = {
      decisionId: decision.decisionId, decisionRevisionId, intakeOperationRef: operationRef,
      findings: held.map(({ entryKey: _, ...citation }) => citation),
      ...(privateIncompleteCoverage.length ? { privateIncompleteCoverage } : {}),
      ...(status === "unknown" ? { evidenceStatus: status } : {}),
    };
    await claimIntake.admission.putEvidence(tx, decisionRevisionId, evidence as unknown as JsonValue);
  });
}

/**
 * The private evidence of a decision, or null when none was recorded. For a caller that
 * has already authorized access to withheld Findings; it applies no authorization itself.
 */
export async function privateAdmissionEvidence(
  tx: StoreTransaction, decisionRevisionId: RevisionId,
): Promise<PrivateAdmissionEvidence | null> {
  return await claimIntake.admission.evidence(tx, decisionRevisionId) as unknown as PrivateAdmissionEvidence | null;
}

/** Compare the original private request, even after release. Never include
 * this input or its digest in the public operation identity. */
export async function checkPrivateAdmissionReplay(
  tx: StoreTransaction, decisionRevisionId: RevisionId, privateIncompleteCoverage: readonly IncompleteCoverage[] = [],
): Promise<void> {
  const evidence = await privateAdmissionEvidence(tx, decisionRevisionId);
  if (!evidence || evidence.decisionRevisionId !== decisionRevisionId ||
      canonicalize(evidence.privateIncompleteCoverage ?? []) !== canonicalize(privateIncompleteCoverage)) {
    throw new PersistenceError("operation-ref-reused", "Operation reference already used");
  }
}
