import { appendToMapList } from "../appendToMapList.js";
import type { JsonValue } from "../jsonValue.js";
import { isIdentifyingAttribute } from "./attributeRank.js";
import { isRecord } from "../../kernel/isRecord.js";

const tagKey = (tag: string, key: string) => `${tag}\u0000${key}`;

const attributesByTag = (items: readonly JsonValue[]) => {
  const byTag = new Map<string, Record<string, string>[]>();
  for (const item of items) {
    if (!isRecord(item) || typeof item.name !== "string") continue;
    const attributes = isRecord(item.attributes) ? item.attributes : {};
    const strings = Object.fromEntries(
      Object.entries(attributes).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
    appendToMapList(byTag, item.name, strings);
  }
  return byTag;
};

const sequenceStarts = (members: readonly Record<string, string>[]) => {
  const starts = new Map<string, "0" | "1">();
  for (const [key, start] of Object.entries(members[0] ?? {})) {
    if ((start !== "0" && start !== "1") || !isIdentifyingAttribute(key))
      continue;
    const offset = Number(start);
    if (
      members.every((member, index) => member[key] === String(offset + index))
    )
      starts.set(key, start);
  }
  return starts;
};

const aloneBy = (members: readonly Record<string, string>[], other: string) => {
  const indexes = new Map<string, number>();
  for (const [index, member] of members.entries()) {
    const value = member[other];
    if (value !== undefined)
      indexes.set(value, indexes.has(value) ? -1 : index);
  }
  for (const [value, index] of indexes) if (index === -1) indexes.delete(value);
  return indexes;
};

const shifted = (
  newer: readonly Record<string, string>[],
  older: readonly Record<string, string>[],
  key: string,
) => {
  const change = newer.length - older.length;
  if (change === 0) return false;
  const others = new Set(
    [...newer, ...older].flatMap((member) => Object.keys(member)),
  );
  others.delete(key);
  const moves = new Map<number, number>();
  for (const other of others) {
    const before = aloneBy(older, other);
    for (const [value, index] of aloneBy(newer, other)) {
      const old = before.get(value);
      if (old === undefined) continue;
      const move = Number(newer[index]?.[key]) - Number(older[old]?.[key]);
      if ((moves.get(old) ?? move) !== move) return false;
      moves.set(old, move);
    }
  }
  let reached = 0;
  for (const [, move] of [...moves].toSorted(
    ([left], [right]) => left - right,
  )) {
    const size = Math.sign(change) * move;
    if (size < reached || size > Math.abs(change)) return false;
    reached = size;
  }
  return reached > 0;
};

export const memberPositionKeys = (
  newer: readonly JsonValue[],
  older: readonly JsonValue[],
) => {
  const before = attributesByTag(older);
  const positional = new Set<string>();
  const saved = new Set<string>();
  for (const [tag, members] of attributesByTag(newer)) {
    const old = before.get(tag) ?? [];
    if (old.length === members.length) continue;
    const oldStarts = sequenceStarts(old);
    for (const [key, start] of sequenceStarts(members)) {
      const oldStart = oldStarts.get(key);
      if (oldStart === undefined) continue;
      if (start === "0" && oldStart === "0") saved.add(tagKey(tag, key));
      if (shifted(members, old, key)) positional.add(tagKey(tag, key));
    }
  }
  return { positional, saved };
};

export const isPositionalKey = (
  keys: ReadonlySet<string>,
  tag: string,
  key: string,
) => keys.has(tagKey(tag, key));

const trailingNumber = (value: string | undefined): number =>
  Number(/(?<n>\d+)\D*$/u.exec(value ?? "")?.groups?.n ?? Number.NaN);

const numbersInOrder = (numbers: readonly number[]): boolean => {
  const [first, second] = numbers;
  if (first === undefined || second === undefined) return false;
  const step = second - first;
  return (
    Math.abs(step) === 1 &&
    numbers.every((number, index) => number === first + step * index)
  );
};

export const numberedInOrder = (
  members: readonly JsonValue[],
  tag: string,
  key: string,
): boolean =>
  numbersInOrder(
    (attributesByTag(members).get(tag) ?? []).map((attributes) =>
      trailingNumber(attributes[key]),
    ),
  );

export const numberedAttributes = (
  members: readonly JsonValue[],
  tag: string,
): ReadonlySet<string> => {
  const attributes = attributesByTag(members).get(tag) ?? [];
  const keys = Object.keys(attributes[0] ?? {});
  return new Set(
    keys.filter(
      (key) =>
        attributes.every((member) => Object.hasOwn(member, key)) &&
        numbersInOrder(attributes.map((member) => trailingNumber(member[key]))),
    ),
  );
};
