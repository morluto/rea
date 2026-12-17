import type { JsonValue } from "../jsonValue.js";
import {
  ownMember,
  isObject,
  pointerTo,
  type JsonObject,
  type StateEntity,
} from "./environmentStateRules.js";
import type { FieldRule } from "./environmentStateWriteRules.js";
import type { ChangeEvidence } from "./environmentStateWriteStamps.js";
import {
  isUuid,
  seededUuid,
} from "../environment/environmentStateWriteValues.js";

export const GENERATED: ReadonlySet<FieldRule["rule"]> = new Set([
  "identity",
  "sequence",
  "unique",
]);

export const freshUuid = (evidence: ChangeEvidence, field: string): boolean => {
  const before = ownMember(evidence.before, field);
  const after = ownMember(evidence.after, field);
  if (!isUuid(before) || !isUuid(after)) return false;
  const fresh = after.toLowerCase();
  if (before.toLowerCase() === fresh) return false;
  for (const [name, value] of Object.entries(evidence.after))
    if (name !== field && uuidsIn(value).has(fresh)) return false;
  return (
    !uuidsIn(evidence.call.body).has(fresh) &&
    !evidence.others.some((other) => uuidsIn(other).has(fresh))
  );
};

export interface Renewal {
  readonly uuids: ReadonlyMap<string, string>;
  readonly pointers: string[];
}

interface Paired {
  readonly renewed: Map<string, string>;
  readonly changedAt: Set<string>;
  readonly keptAt: Set<string>;
  readonly kept: Set<string>;
}

const childPointer = (pointer: string, key: string | number): string =>
  `${pointer}${typeof key === "number" ? "/*" : pointerTo(key)}`;

const pairUuids = (before: JsonValue, after: JsonValue): Paired | undefined => {
  const paired: Paired = {
    renewed: new Map(),
    changedAt: new Set(),
    keptAt: new Set(),
    kept: new Set(),
  };
  const pending: (readonly [JsonValue, JsonValue, string])[] = [
    [before, after, ""],
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [was, now, pointer] = next;
    if (isUuid(was) && isUuid(now)) {
      if (was === now) {
        paired.kept.add(was.toLowerCase());
        paired.keptAt.add(pointer);
      } else if (
        was.toLowerCase() === now.toLowerCase() ||
        (paired.renewed.get(was.toLowerCase()) ?? now.toLowerCase()) !==
          now.toLowerCase()
      )
        return undefined;
      else {
        paired.renewed.set(was.toLowerCase(), now.toLowerCase());
        paired.changedAt.add(pointer);
      }
    } else if (Array.isArray(was) && Array.isArray(now)) {
      if (was.length !== now.length) return undefined;
      for (const [index, item] of was.entries())
        pending.push([item, now[index]!, childPointer(pointer, index)]);
    } else if (isObject(was) && isObject(now)) {
      const keys = Object.keys(was);
      if (keys.length !== Object.keys(now).length) return undefined;
      for (const key of keys) {
        if (!Object.hasOwn(now, key)) return undefined;
        pending.push([
          ownMember(was, key)!,
          now[key]!,
          childPointer(pointer, key),
        ]);
      }
    } else if (was !== now) return undefined;
  }
  return paired;
};

export const renewedUuids = (
  before: JsonValue,
  after: JsonValue,
): Renewal | undefined => {
  const paired = pairUuids(before, after);
  if (paired === undefined || paired.renewed.size === 0) return undefined;
  const { renewed, changedAt, keptAt, kept } = paired;
  const old = [...renewed.keys()];
  const fresh = [...renewed.values()];
  const held = new Set([...kept, ...old]);
  return [...changedAt].every((at) => !keptAt.has(at)) &&
    old.every((uuid) => !kept.has(uuid)) &&
    new Set(fresh).size === fresh.length &&
    fresh.every((uuid) => !held.has(uuid))
    ? { uuids: renewed, pointers: [...changedAt].sort() }
    : undefined;
};

export const uuidsIn = (value: JsonValue | undefined): Set<string> => {
  const found = new Set<string>();
  const pending: JsonValue[] = value === undefined ? [] : [value];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (isUuid(next)) found.add(next.toLowerCase());
    else if (Array.isArray(next) || isObject(next))
      for (const child of Object.values(next)) pending.push(child);
  }
  return found;
};

export const renewedRule = (
  field: string,
  change: { readonly before: JsonValue; readonly after: JsonValue },
  others: readonly JsonObject[],
): FieldRule | undefined => {
  const renewal = renewedUuids(change.before, change.after);
  if (renewal === undefined) return undefined;
  const held = uuidsIn(others.map((other) => ownMember(other, field) ?? null));
  return [...renewal.uuids.values()].every(
    (uuid) => !held.has(uuid.toLowerCase()),
  )
    ? { field, rule: "renewed", pointers: renewal.pointers }
    : undefined;
};

export const unexplainedRenewals = (
  rules: readonly FieldRule[],
  evidence: ChangeEvidence,
): string[] => {
  const { before, after, call, others } = evidence;
  const generated = new Set(
    rules.filter((rule) => rule.rule === "renewed").map((rule) => rule.field),
  );
  if (generated.size === 0) return [];
  const held = uuidsIn([
    before,
    call.body,
    ...others,
    ...Object.entries(after)
      .filter(([field]) => !generated.has(field))
      .map(([, value]) => value),
  ]);
  const renewed = new Map<string, string>();
  const owners = new Map<string, string>();
  const fields = new Set<string>();
  for (const rule of rules) {
    if (rule.rule !== "renewed") continue;
    const renewal = renewedUuids(
      ownMember(before, rule.field)!,
      ownMember(after, rule.field)!,
    );
    for (const [was, now] of renewal?.uuids ?? []) {
      if (
        held.has(now) ||
        (renewed.get(was) ?? now) !== now ||
        (owners.get(now) ?? was) !== was
      )
        fields.add(rule.field);
      renewed.set(was, now);
      owners.set(now, was);
    }
  }
  return [...fields];
};

export const callRenewal = (seed: string): ((uuid: string) => string) => {
  const order = new Map<string, number>();
  return (uuid) => {
    const key = uuid.toLowerCase();
    if (!order.has(key)) order.set(key, order.size);
    return seededUuid(`${seed}:${String(order.get(key))}`, uuid);
  };
};

export const otherFields = (
  entities: readonly StateEntity[],
  named: { readonly collection: string; readonly id: string },
): JsonObject[] =>
  entities
    .filter(
      (entity) =>
        entity.id !== named.id || entity.collection !== named.collection,
    )
    .map((entity) => entity.fields);
