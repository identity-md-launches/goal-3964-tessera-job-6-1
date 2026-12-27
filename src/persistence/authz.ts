import {
  ACTOR_ID_PATTERN, ADMISSION_ACTIONS, CAPABILITY_ACTIONS, CAPABILITY_ID_PATTERN,
  COLLECTION_ID_PATTERN, ISO_INSTANT_PATTERN,
  MAX_CAPABILITY_SUBJECTS, SUBJECT_FIELDS, TARGETLESS_ACTIONS,
  type ActorId, type AdmissionAuthority, type Authorizer, type AuthzDecision, type AuthzRequest,
  type Capability, type CapabilityAction, type CollectionId, type DenyReason, type Grants, type RecordType,
} from "./contracts.js";

const fields = new Set(["id", "actorId", "actions", "recordTypes", "subjects", "collectionId", "notBefore", "expiresAt"]);
const authorityFields = new Set(["tesseraCore", "collections"]);
const coreFields = new Set(["collectionId", "designatedAuthority"]);
const curatorFields = new Set(["collectionId", "curators"]);
const actions: readonly CapabilityAction[] = [...CAPABILITY_ACTIONS, ...ADMISSION_ACTIONS];
const types = Object.keys(SUBJECT_FIELDS) as RecordType[];

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new TypeError("Invalid capability grant");
}

function object(value: unknown): value is object {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Never invoke caller getters or consult inherited policy fields.
function data(value: object, key: PropertyKey): unknown {
  const field = Object.getOwnPropertyDescriptor(value, key);
  requireValid(field?.enumerable && Object.hasOwn(field, "value"));
  return field.value;
}

function instant(value: unknown): value is string {
  return typeof value === "string" && ISO_INSTANT_PATTERN.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function list<T extends string = string>(
  value: unknown, maximum: number, choices?: readonly T[],
): readonly T[] {
  requireValid(Array.isArray(value));
  const length = value.length;
  requireValid(Number.isSafeInteger(length) && length > 0 && length <= maximum);
  const result = new Set<T>();
  for (let i = 0; i < length; i++) {
    const item = data(value, i);
    requireValid(typeof item === "string" && !/[\uD800-\uDFFF]/u.test(item));
    requireValid(!choices || choices.includes(item as T));
    result.add(item as T);
  }
  requireValid(result.size === length && Reflect.ownKeys(value).length === length + 1);
  return Object.freeze([...result]);
}

function isAdmission(action: unknown): boolean {
  return (ADMISSION_ACTIONS as readonly unknown[]).includes(action);
}

function collection(value: unknown): value is CollectionId {
  return typeof value === "string" && COLLECTION_ID_PATTERN.test(value);
}

function actor(value: unknown): value is ActorId {
  return typeof value === "string" && ACTOR_ID_PATTERN.test(value);
}

/** Copies a plain object that has only `allowed` own data fields. */
function plain(value: unknown, allowed: ReadonlySet<string>): Record<string, unknown> {
  requireValid(object(value));
  const proto = Object.getPrototypeOf(value);
  requireValid(proto === null || proto === Object.prototype);
  const input: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    requireValid(typeof key === "string" && allowed.has(key));
    input[key] = data(value, key);
  }
  return input;
}

function snapshot(value: unknown): Capability {
  const input = plain(value, fields);
  const { id, actorId, collectionId, notBefore, expiresAt } = input;
  requireValid(typeof id === "string" && CAPABILITY_ID_PATTERN.test(id));
  requireValid(actor(actorId));
  requireValid(notBefore === undefined || instant(notBefore));
  requireValid(!("notBefore" in input) || notBefore !== undefined);
  requireValid(expiresAt === undefined || instant(expiresAt));
  requireValid(!("expiresAt" in input) || expiresAt !== undefined);
  requireValid(notBefore === undefined || expiresAt === undefined || notBefore < expiresAt);
  const granted = list(input.actions, actions.length, actions);
  if (granted.some(isAdmission)) {
    // One action in one collection, and no record filter that would be ignored.
    requireValid(granted.length === 1 && collection(collectionId));
    requireValid(input.recordTypes === "*" && !("subjects" in input));
  } else {
    requireValid(!("collectionId" in input));
  }

  return Object.freeze({
    id, actorId,
    actions: granted,
    recordTypes: input.recordTypes === "*" ? "*" as const : list(input.recordTypes, types.length, types),
    ...("subjects" in input ? { subjects: list(input.subjects, MAX_CAPABILITY_SUBJECTS) } : {}),
    ...(collection(collectionId) ? { collectionId } : {}),
    ...(notBefore === undefined ? {} : { notBefore }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  });
}

/** Private copy of who holds curatorial authority in each configured collection. */
function curatorship(value: unknown) {
  const input = plain(value, authorityFields);
  const { collectionId: core, designatedAuthority } = plain(input.tesseraCore, coreFields);
  requireValid(collection(core) && actor(designatedAuthority));
  const curators = new Map<CollectionId, ReadonlySet<ActorId>>([[core, new Set([designatedAuthority])]]);
  requireValid(Array.isArray(input.collections));
  for (let i = 0; i < input.collections.length; i++) {
    const { collectionId, curators: named } = plain(data(input.collections, i), curatorFields);
    requireValid(collection(collectionId) && !curators.has(collectionId));
    requireValid(Array.isArray(named));
    const members = named.length === 0 ? [] : list(named, Number.MAX_SAFE_INTEGER);
    requireValid(members.every(actor));
    curators.set(collectionId, new Set(members));
  }
  return { core, curators };
}

function deny(reason: DenyReason): AuthzDecision {
  return { allowed: false, reason, message: `Authorization denied (${reason})` };
}

/**
 * Only the trusted host configures grants. Their original references serve as
 * handles; decisions always use private immutable copies of the policy.
 * `admission` is trusted the same way and names each collection's curators and
 * Tessera Core's designated authority. It limits admission grants and never
 * replaces one; without it every admission action is denied.
 */
export function createAuthorizer(grants: Grants, admission?: AdmissionAuthority): Authorizer {
  const issued = new WeakMap<object, Capability>();
  const ids = new Set<string>();
  try {
    requireValid(Array.isArray(grants));
    for (let i = 0; i < grants.length; i++) {
      const handle = data(grants, i);
      requireValid(object(handle));
      const grant = snapshot(handle);
      requireValid(!ids.has(grant.id) && !issued.has(handle));
      ids.add(grant.id);
      issued.set(handle, grant);
    }
  } catch {
    throw new TypeError("Invalid or duplicate capability grant");
  }
  let authority: ReturnType<typeof curatorship> | undefined;
  try {
    authority = admission === undefined ? undefined : curatorship(admission);
  } catch {
    throw new TypeError("Invalid admission authority");
  }

  /** The collection checks of an admission action, once its grant is known to name it. */
  function outsideCollection(
    grant: Capability, action: CapabilityAction, collectionId: CollectionId, actorId: ActorId,
  ): DenyReason | null {
    if (collectionId !== grant.collectionId) return "collection-out-of-scope";
    const curators = authority?.curators.get(collectionId);
    if (!curators) return "unknown-collection";
    // Anyone granted it may submit; only the collection's own curators may judge.
    if (action === "admission.submit" || curators.has(actorId)) return null;
    return collectionId === authority?.core ? "not-designated-authority" : "not-curator";
  }

  function authorize(request: AuthzRequest): AuthzDecision {
    let actorId: unknown;
    try {
      const actor = request.actor;
      if (!object(actor)) return deny("no-actor");
      actorId = data(actor, "id");
      if (typeof actorId !== "string" || !ACTOR_ID_PATTERN.test(actorId)) return deny("no-actor");
    } catch {
      return deny("no-actor");
    }

    try {
      const handle = request.capability;
      if (handle === undefined || handle === null) return deny("no-capability");
      if (!object(handle)) return deny("malformed");
      const presented = snapshot(handle);
      const grant = issued.get(handle);
      // Fixed field order and only strings and ordered string lists make
      // equality of these snapshots equivalent to canonical JSON equality.
      if (!grant || JSON.stringify(presented) !== JSON.stringify(grant)) return deny("unknown-capability");
      if (actorId !== grant.actorId) return deny("actor-mismatch");
      const action = request.action;
      if (!grant.actions.includes(action)) return deny("action-not-granted");

      const targets = request.targets;
      if (!Array.isArray(targets)) return deny("malformed");
      const count = targets.length;
      // Archive, intake and admission actions act on no named record: empty targets, and
      // only an unfiltered grant over every record type. The action itself
      // must be granted by name; no other action implies it.
      const admissionAction = isAdmission(action);
      const archive = admissionAction || (TARGETLESS_ACTIONS as readonly string[]).includes(action);
      if (!Number.isSafeInteger(count) || count < 0 || archive !== (count === 0)) return deny("malformed");
      if (archive && grant.recordTypes !== "*") return deny("type-out-of-scope");
      const subjects = grant.subjects && new Set(grant.subjects);
      if (archive && subjects) return deny("subject-out-of-scope");
      let outside = false;
      for (let i = 0; i < count; i++) {
        const target = data(targets, i);
        if (!object(target)) return deny("malformed");
        const type = data(target, "recordType");
        if (typeof type !== "string" || !Object.hasOwn(SUBJECT_FIELDS, type)
          || (grant.recordTypes !== "*" && !grant.recordTypes.includes(type as RecordType))) {
          return deny("type-out-of-scope");
        }
        const subject = data(target, "subjectId");
        if (typeof subject !== "string" || /[\uD800-\uDFFF]/u.test(subject)) return deny("malformed");
        if (subjects && !subjects.has(subject)) outside = true;
      }
      if (outside) return deny("subject-out-of-scope");
      const collectionId: unknown = request.collectionId;
      if (admissionAction) {
        if (!collection(collectionId)) return deny("malformed");
        const refused = outsideCollection(grant, action, collectionId, actorId);
        if (refused) return deny(refused);
      } else if (collectionId !== undefined) {
        return deny("malformed");
      }
      const at = request.at;
      if (!instant(at)) return deny("malformed");
      if (grant.notBefore && at < grant.notBefore) return deny("not-yet-valid");
      if (grant.expiresAt && at >= grant.expiresAt) return deny("expired");
      return { allowed: true, actorId, capabilityId: grant.id };
    } catch {
      return deny("malformed");
    }
  }

  return Object.freeze({ authorize });
}
