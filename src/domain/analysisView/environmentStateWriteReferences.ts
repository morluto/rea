import { countValues } from "../valueCounts.js";
import type { JsonValue } from "../jsonValue.js";
import { err, ok, type Result } from "../result.js";
import {
  isObject,
  same,
  scalarText,
  type JsonObject,
  type StateEntity,
} from "./environmentStateRules.js";
import { normalizedFieldName } from "../environment/environmentStateWords.js";
import type { FieldRule, WriteBody } from "./environmentStateWriteRules.js";

type ReferenceRule = Extract<FieldRule, { rule: "reference" }>;

export type ReferencedEntity = (
  type: string,
  id: string,
) => readonly JsonObject[];

const stemOf = (name: string): string =>
  normalizedFieldName(name.replace(/(?:Id|ID|_id|_ID|Ids|_ids)$/u, ""));

const projects = (object: JsonObject, fields: JsonObject): boolean =>
  Object.entries(object).every(
    ([key, value]) => Object.hasOwn(fields, key) && same(fields[key], value),
  );

export const referenceRule = (
  field: string,
  value: JsonValue | undefined,
  body: JsonObject,
  named: (id: string) => readonly StateEntity[],
): ReferenceRule | undefined => {
  if (Array.isArray(value)) return listReferenceRule(field, value, body, named);
  if (!isObject(value) || Object.keys(value).length < 2) return undefined;
  const candidates: { member: string; type: string }[] = [];
  for (const [member, sent] of Object.entries(body)) {
    const id = scalarText(sent);
    if (id === undefined || id.length === 0) continue;
    const held = named(id);
    const counts = countValues(held.map((entity) => entity.type));
    for (const entity of held)
      if (counts.get(entity.type) === 1 && projects(value, entity.fields))
        candidates.push({ member, type: entity.type });
  }
  const chosen =
    candidates.length === 1
      ? candidates
      : candidates.filter(({ member }) => stemOf(member) === stemOf(field));
  return chosen.length === 1
    ? {
        field,
        rule: "reference",
        member: chosen[0]!.member,
        type: chosen[0]!.type,
        fields: Object.keys(value),
      }
    : undefined;
};

const projectedType = (
  element: JsonObject,
  held: readonly StateEntity[],
): string | undefined => {
  let match: StateEntity | undefined;
  for (const entity of held) {
    if (!projects(element, entity.fields)) continue;
    if (match !== undefined) return undefined;
    match = entity;
  }
  if (match === undefined) return undefined;
  const type = match.type;
  let seen = false;
  for (const entity of held) {
    if (entity.type !== type) continue;
    if (seen) return undefined;
    seen = true;
  }
  return type;
};

const listReferenceRule = (
  field: string,
  value: readonly JsonValue[],
  body: JsonObject,
  named: (id: string) => readonly StateEntity[],
): ReferenceRule | undefined => {
  const first = value[0];
  if (!isObject(first)) return undefined;
  const recorded = Object.keys(first);
  if (recorded.length === 0) return undefined;
  const stems = new Set([stemOf(field), stemOf(field).replace(/s$/u, "")]);
  const members = Object.entries(body).filter(([member, sent]) => {
    if (!Array.isArray(sent) || sent.length !== value.length) return false;
    if (stems.has(stemOf(member))) return true;
    const plural = member.replace(/(?:IDs|_IDS)$/u, "Ids");
    return plural !== member && stems.has(stemOf(plural));
  });
  if (members.length !== 1) return undefined;
  const [member, sent] = members[0]! as [string, JsonValue[]];
  let type: string | undefined;
  let fieldSet: ReadonlySet<string> | undefined;
  for (const [index, element] of value.entries()) {
    if (!isObject(element)) return undefined;
    if (index > 0) {
      // Compare only the enumerable own fields, keeping the first element's order.
      const fields = Object.keys(element);
      if (fields.length !== recorded.length) return undefined;
      const expected = (fieldSet ??= new Set(recorded));
      if (fields.some((name) => !expected.has(name))) return undefined;
    }
    const id = scalarText(sent[index]);
    const held = id === undefined ? [] : named(id);
    const matched = projectedType(element, held);
    if (matched === undefined || (type !== undefined && matched !== type))
      return undefined;
    type = matched;
  }
  if (type === undefined) return undefined;
  return {
    field,
    rule: "reference",
    member,
    type,
    fields: recorded,
    many: true,
  };
};

export const emptyReference = (
  sent: JsonValue | undefined,
  stored: JsonValue | undefined,
): boolean =>
  (sent === null && stored === null) ||
  (Array.isArray(sent) &&
    sent.length === 0 &&
    Array.isArray(stored) &&
    stored.length === 0);

export const referencedValue = (
  rule: ReferenceRule,
  body: JsonObject,
  referenced: ReferencedEntity | undefined,
  blank?: WriteBody["blank"],
): Result<JsonValue | undefined, string> => {
  if (!Object.hasOwn(body, rule.member)) return ok(undefined);
  const sent = body[rule.member]!;
  if (
    sent === null &&
    blank?.some((entry) => entry.member === rule.member && entry.sent === null)
  )
    return ok(null);
  if (rule.many === true) {
    if (!Array.isArray(sent))
      return err(`Member ${rule.member} sends no list of ids.`);
    const { many: _many, ...single } = rule;
    const values: JsonValue[] = [];
    for (const one of sent) {
      const value = referencedValue(single, { [rule.member]: one }, referenced);
      if (!value.ok) return value;
      values.push(value.value ?? null);
    }
    return ok(values);
  }
  const id = scalarText(sent);
  const held = id === undefined ? [] : (referenced?.(rule.type, id) ?? []);
  const [fields] = held;
  if (fields === undefined)
    return err(
      `Member ${rule.member} names no entity of ${rule.type} the environment holds, which ${rule.field} repeats.`,
    );
  if (held.length > 1)
    return err(
      `Member ${rule.member} names entities of ${rule.type} in ${held.length} collections, so ${rule.field} cannot tell which it repeats.`,
    );
  return ok(
    Object.fromEntries(
      rule.fields.flatMap((key) =>
        Object.hasOwn(fields, key) ? [[key, fields[key]!]] : [],
      ),
    ),
  );
};
