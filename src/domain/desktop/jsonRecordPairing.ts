import type { JsonValue } from "../jsonValue.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import { isTimestamp } from "./appTask.js";
import {
  isGeneratedId,
  isNameLikeKey,
  isPlaceholder,
} from "./attributeRank.js";
import { MAX_INSIDE_STEPS, spellCondition } from "./viewSelector.js";
import { isRecord, ownField as own } from "../../kernel/isRecord.js";

const OWN_ID = ["uid", "uuid", "guid", "id", "_id", "key"];
const ID_FIELD = /[_-]id$|[a-z]Id$/u;
export const isRecordIdField = (field: string): boolean =>
  OWN_ID.includes(field.toLowerCase()) ||
  (ID_FIELD.test(field) && !/^[@>]|[=[\]]/u.test(field));

const KIND_FIELD = /^(?:type|kind|format|category)$/iu;

const MAX_NAME = 64;
const MAX_TALLIES = 64;

const namesEach = (members: readonly JsonValue[], key: string) => {
  const values = members.map((member) =>
    isRecord(member) ? member[key] : undefined,
  );
  return (
    values.every(
      (value) =>
        typeof value === "string" && value !== "" && !value.includes("]["),
    ) && new Set(values).size === values.length
  );
};

const stringAt = (record: JsonValue, path: readonly string[]) => {
  let found: JsonValue | undefined = record;
  for (const key of path) found = isRecord(found) ? own(found, key) : undefined;
  return typeof found === "string" ? found : undefined;
};

const isName = (value: string) =>
  value.length <= MAX_NAME &&
  /[\p{L}\d]/u.test(value) &&
  !value.includes("][") &&
  !isTimestamp(value) &&
  !isGeneratedId(value) &&
  !isPlaceholder(value);

const namePath = (
  record: Record<string, JsonValue>,
  names: (path: readonly string[]) => boolean,
): readonly string[] | undefined => {
  let level = [{ path: [] as string[], fields: record }];
  for (let depth = 0; depth < MAX_INSIDE_STEPS; depth += 1) {
    const next: typeof level = [];
    for (const { path, fields } of level)
      for (const [key, value] of Object.entries(fields))
        if (key === "" || /[=[\]/]/u.test(key)) continue;
        else if (isRecord(value))
          next.push({ path: [...path, key], fields: value });
        else if (
          typeof value === "string" &&
          isNameLikeKey(key) &&
          isName(value) &&
          names([...path, key])
        )
          return [...path, key];
    level = next;
  }
  return undefined;
};

export const jsonCountKind = (record: JsonValue | undefined) => {
  if (!isRecord(record)) return undefined;
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (
      KIND_FIELD.test(key) &&
      typeof value === "string" &&
      !value.includes("][")
    )
      return { key, value };
  }
  return undefined;
};

const tally = (members: readonly JsonValue[]) => {
  const counted = new Map<string, Map<string, number>>();
  return (
    kind: string | undefined,
    path: readonly string[],
    of: JsonValue,
  ): number | undefined => {
    const held = (member: JsonValue) => {
      const name = stringAt(member, path);
      const sort = kind === undefined ? "" : stringAt(member, [kind]);
      return name === undefined || sort === undefined
        ? undefined
        : compositeKey([sort, name]);
    };
    const id = JSON.stringify([kind ?? null, path]);
    let counts = counted.get(id);
    if (counts === undefined) {
      if (counted.size >= MAX_TALLIES) return undefined;
      counts = new Map();
      for (const member of members) {
        const at = held(member);
        if (at !== undefined) counts.set(at, (counts.get(at) ?? 0) + 1);
      }
      counted.set(id, counts);
    }
    const at = held(of);
    return at === undefined ? 0 : (counts.get(at) ?? 0);
  };
};

const spellName = (
  record: Record<string, JsonValue>,
  kind: string | undefined,
  path: readonly string[],
) => {
  const value = stringAt(record, path);
  if (value === undefined) return undefined;
  const key = path.join("/");
  const prefix = path.length === 1 && !/^[@>]/u.test(key) ? "" : ">";
  const sort =
    kind === undefined
      ? ""
      : spellCondition({
          prefix: "",
          key: kind,
          value: stringAt(record, [kind]) ?? "",
        });
  return `${sort}${spellCondition({ prefix, key, value })}`;
};

type Tally = ReturnType<typeof tally>;

const nameOf = (
  record: JsonValue,
  here: Tally,
  there: Tally,
  partner?: JsonValue,
) => {
  if (!isRecord(record) || (partner !== undefined && !isRecord(partner)))
    return undefined;
  const kind = jsonCountKind(record)?.key;
  const path = namePath(
    record,
    partner === undefined
      ? (at) => here(kind, at, record) === 1 && there(kind, at, record) === 0
      : (at) =>
          (kind === undefined ||
            stringAt(record, [kind]) === stringAt(partner, [kind])) &&
          stringAt(record, at) === stringAt(partner, at) &&
          here(kind, at, record) === 1 &&
          there(kind, at, partner) === 1,
  );
  return path === undefined ? undefined : spellName(record, kind, path);
};

interface Side {
  readonly keys: readonly string[];
  readonly partners: readonly (number | undefined)[];
}

/**
 * Pair the JSON records of two versions of an array by an id field each
 * holds alone at both ends (`ID_FIELD`), as TreeLine's nodes by their `uid`,
 * whatever order the app saves them in, and name each by that id, as
 * `[id=chores]`, unless the app generated it (`isGeneratedId`): then a
 * member both versions hold by a name-like field inside it (`nameOf`),
 * else by its id, as `[uid=7584d494d9f511f1a873edd4f1920549]`; and a member
 * only one version holds, which another save would give another id, by a
 * name-like field inside it (`nameOf`), else only by position. Undefined
 * when the members are not all JSON records or no such field names each.
 */
export const pairRecordsById = (
  newer: readonly JsonValue[],
  older: readonly JsonValue[],
):
  | {
      readonly newer: Side;
      readonly older: Side;
      readonly generatedIds: {
        readonly field: string;
        readonly selectors: ReadonlySet<string>;
      };
    }
  | undefined => {
  const [first] = [...newer, ...older];
  if (!isRecord(first) || ![...newer, ...older].every(isRecord))
    return undefined;
  const key = Object.keys(first ?? {})
    .filter(
      (field) =>
        isRecordIdField(field) &&
        namesEach(newer, field) &&
        namesEach(older, field),
    )
    .toSorted((left, right) => {
      const rank = (field: string) => {
        const own = OWN_ID.indexOf(field.toLowerCase());
        return own < 0 ? OWN_ID.length : own;
      };
      return (
        rank(left) - rank(right) ||
        Number(OWN_ID.includes(right)) - Number(OWN_ID.includes(left))
      );
    })[0];
  if (key === undefined) return undefined;
  const idOf = (member: JsonValue) =>
    isRecord(member) ? String(member[key]) : "";
  const counts = { newer: tally(newer), older: tally(older) };
  const olderById = new Map(
    older.map((member, index) => [idOf(member), index]),
  );
  const olderPartners = Array<number | undefined>(older.length).fill(undefined);
  const newerPartners = newer.map((member, index) => {
    const partner = olderById.get(idOf(member));
    if (partner !== undefined) olderPartners[partner] = index;
    return partner;
  });
  const idKey = (member: JsonValue) => `[${key}=${idOf(member)}]`;
  const generatedSelectors = new Set<string>();
  const newerKeys = newer.map((member, index) => {
    const partner = newerPartners[index];
    if (!isGeneratedId(idOf(member))) return idKey(member);
    if (partner !== undefined)
      return (
        nameOf(member, counts.newer, counts.older, older[partner] ?? null) ??
        idKey(member)
      );
    const selector =
      nameOf(member, counts.newer, counts.older) ?? String(index);
    generatedSelectors.add(selector);
    return selector;
  });
  const olderKeys = older.map((member, index) => {
    const partner = olderPartners[index];
    if (partner !== undefined) return newerKeys[partner] ?? idKey(member);
    return isGeneratedId(idOf(member))
      ? (nameOf(member, counts.older, counts.newer) ?? String(index))
      : idKey(member);
  });
  return {
    newer: { keys: newerKeys, partners: newerPartners },
    older: { keys: olderKeys, partners: olderPartners },
    generatedIds: { field: key, selectors: generatedSelectors },
  };
};
