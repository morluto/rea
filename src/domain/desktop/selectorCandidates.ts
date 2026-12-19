import type { JsonValue } from "../jsonValue.js";
import { isTimestamp } from "./appTask.js";
import {
  isGeneratedId,
  isGuid,
  isIdentifyingAttribute,
  isNameLikeKey,
  isPlaceholder,
  isSaveNumberedId,
  rankAttributes,
} from "./attributeRank.js";
import { selectorOf, spellCondition, type Condition } from "./viewSelector.js";
import { isRecord, ownField as own } from "../../kernel/isRecord.js";

export const attributesOf = (member: JsonValue) => {
  const attributes = isRecord(member) ? own(member, "attributes") : undefined;
  return isRecord(attributes) ? attributes : {};
};

export interface Candidates {
  readonly name: string;
  readonly number: number;
  readonly ids: readonly string[];
  readonly choosable: number;
  readonly byChild: number;
  readonly identified: number;
  readonly generated: number;
  readonly pairable: readonly string[];
}

export const MAX_PAIRED = 6;

export type Attribute = Omit<Condition, "prefix">;

export const condition = ({ key, value }: Attribute) =>
  spellCondition({ prefix: "@", key, value });

export const pairSuffix = (first: Attribute, second: Attribute) =>
  first.key < second.key
    ? `${condition(first)}${condition(second)}`
    : `${condition(second)}${condition(first)}`;

const MAX_CHILD_TEXT = 64;

const shortText = (element: JsonValue): string | undefined => {
  let text = "";
  let space = false;
  const append = (node: string) => {
    for (const character of node)
      if (" \t\r\n".includes(character)) space = text !== "";
      else {
        text += `${space ? " " : ""}${character}`;
        space = false;
        if (text.length > MAX_CHILD_TEXT) return false;
      }
    return true;
  };
  const pending: JsonValue[] = [element];
  for (let node = pending.pop(); node !== undefined; node = pending.pop())
    if (typeof node === "string") {
      if (isTimestamp(node)) continue;
      if (!append(node)) return undefined;
    } else if (isRecord(node) && Array.isArray(node.children))
      for (let index = node.children.length - 1; index >= 0; index -= 1)
        pending.push(node.children[index] ?? null);
  return text;
};

const stepTag = (tag: JsonValue | undefined): tag is string =>
  typeof tag === "string" && tag !== "" && !/[=[\]/@]/u.test(tag);

const elementsOf = (member: JsonValue): Record<string, JsonValue>[] => {
  const children = isRecord(member) ? own(member, "children") : undefined;
  return Array.isArray(children) ? children.filter(isRecord<JsonValue>) : [];
};

const childTexts = (children: ReturnType<typeof elementsOf>) =>
  children.flatMap((child) => {
    const key = own(child, "name");
    if (!stepTag(key)) return [];
    const value = shortText(child);
    return value !== undefined &&
      /[\p{L}\d]/u.test(value) &&
      !value.includes("][") &&
      !isTimestamp(value) &&
      !isGeneratedId(value) &&
      !isPlaceholder(value) &&
      !/\d{10}/u.test(value)
      ? [{ key, value, joined: elementsOf(child).length > 0 }]
      : [];
  });

const spelledInside = (found: readonly Attribute[]) =>
  rankAttributes(found).map(({ key, value }) =>
    spellCondition({ prefix: ">", key, value }),
  );

export const childConditions = (member: JsonValue): string[] => [
  ...new Set(spelledInside(childTexts(elementsOf(member)))),
];

const childIdConditions = (children: ReturnType<typeof elementsOf>): string[] =>
  children.flatMap((child) => {
    const tag = own(child, "name");
    const attributes = own(child, "attributes");
    return stepTag(tag) && isRecord(attributes)
      ? Object.entries(attributes).flatMap(([key, value]) =>
          typeof value === "string" &&
          isIdentifyingAttribute(key) &&
          !/[=[\]/@]/u.test(key) &&
          /[\p{L}\d]/u.test(value) &&
          !value.includes("][") &&
          !isTimestamp(value) &&
          !isPlaceholder(value) &&
          !isGeneratedId(value) &&
          !isGuid(value) &&
          !isSaveNumberedId(key, value)
            ? [spellCondition({ prefix: ">", key: `${tag}@${key}`, value })]
            : [],
        )
      : [];
  });

export const childCandidates = (member: JsonValue): string[] => {
  const children = elementsOf(member);
  const texts = childTexts(children);
  return [
    ...new Set([
      ...spelledInside(texts.filter(({ joined }) => !joined)),
      ...childIdConditions(children),
      ...spelledInside(texts.filter(({ joined }) => joined)),
    ]),
  ];
};

interface CountedVersion {
  readonly members: readonly JsonValue[];
  readonly candidates: readonly (Candidates | undefined)[];
  readonly counts: Map<string, number>;
}

const partnersOf = (versions: readonly CountedVersion[]) => {
  const unpaired = new Map<number, Set<string>>();
  for (const { candidates } of versions)
    for (const member of candidates) {
      if (member === undefined || member.pairable.length <= MAX_PAIRED)
        continue;
      const keys = unpaired.get(member.number) ?? new Set<string>();
      unpaired.set(member.number, keys);
      for (const key of member.pairable.slice(MAX_PAIRED)) keys.add(key);
    }
  const partners = new Map<number, Map<string, Set<string>>>();
  for (const { candidates } of versions)
    for (const member of candidates) {
      const keys = member && unpaired.get(member.number);
      if (member === undefined || keys === undefined) continue;
      // generation-cap: member pairs offered as selector conditions
      const paired = member.pairable.slice(0, MAX_PAIRED);
      for (const key of paired.filter((pairs) => keys.has(pairs))) {
        const byKey = partners.get(member.number) ?? new Map();
        partners.set(member.number, byKey);
        const others = byKey.get(key) ?? new Set<string>();
        byKey.set(key, others);
        for (const other of paired.filter((other) => other !== key))
          others.add(other);
      }
    }
  return partners;
};

export const countUnspelledPairs = (versions: readonly CountedVersion[]) => {
  const partners = partnersOf(versions);
  if (partners.size === 0) return;
  const spelled = (id: string) => versions.some(({ counts }) => counts.has(id));
  for (const { members, candidates, counts } of versions)
    candidates.forEach((member, index) => {
      const item = members[index];
      const attributes = isRecord(item) ? own(item, "attributes") : undefined;
      const byKey = member && partners.get(member.number);
      if (member === undefined || byKey === undefined || !isRecord(attributes))
        return;
      const unpaired = member.pairable.slice(MAX_PAIRED);
      const past = new Set(unpaired);
      for (const key of unpaired)
        for (const other of byKey.get(key) ?? []) {
          const [left, right] = [own(attributes, key), own(attributes, other)];
          if (
            typeof left !== "string" ||
            typeof right !== "string" ||
            (past.has(other) && other < key)
          )
            continue;
          const id = `${String(member.number)}${pairSuffix({ key, value: left }, { key: other, value: right })}`;
          if (spelled(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
        }
    });
};

const keptIdentifier = (
  after: Record<string, JsonValue>,
  before: Record<string, JsonValue>,
  name: string,
) => {
  const value = after[name];
  return typeof value === "string" &&
    value === before[name] &&
    !/[=[\]]/u.test(name) &&
    !value.includes("][") &&
    !isTimestamp(value)
    ? condition({ key: name, value })
    : undefined;
};

const holdsChildren = (member: JsonValue, nested: boolean) => {
  const children = isRecord(member) ? own(member, "children") : undefined;
  if (
    !Array.isArray(children) ||
    children.some((child) => typeof child === "string" && child.trim() !== "")
  )
    return false;
  if (nested) return children.some((child) => isRecord(child));
  const tags = children.flatMap((child) => {
    const tag = isRecord(child) ? own(child, "name") : undefined;
    return typeof tag === "string" ? [tag] : [];
  });
  return new Set(tags).size < tags.length;
};

export const holdingCondition = (
  newer: JsonValue,
  older: JsonValue,
  nested = false,
): string | undefined => {
  if (!holdsChildren(newer, nested)) return undefined;
  const [after, before] = [attributesOf(newer), attributesOf(older)];
  const identifiers = Object.keys(after).filter(isIdentifyingAttribute);
  if (!nested && identifiers.length === 0) return undefined;
  const named = (key: string) => key.toLowerCase() === "name";
  const theirs = new Set(childConditions(older));
  const children = childConditions(newer).filter(
    (spelled) =>
      theirs.has(spelled) &&
      (!nested || isNameLikeKey(selectorOf(spelled)?.[0]?.key ?? "")),
  );
  const kept = (keys: readonly string[]) =>
    keys.flatMap((key) => keptIdentifier(after, before, key) ?? [])[0];
  return (
    kept(identifiers.filter((key) => !named(key))) ??
    children[0] ??
    kept(identifiers.filter(named))
  );
};
