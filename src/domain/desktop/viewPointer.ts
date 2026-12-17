import { appendToMapList } from "../appendToMapList.js";
import { unescapeJsonPointerToken } from "../jsonPointer.js";
import type { JsonValue } from "../jsonValue.js";
import { collapseWhitespace, isTimestamp } from "./appTask.js";
import {
  bracketed,
  insideSteps,
  selectorOf,
  type Condition,
} from "./viewSelector.js";
import { isRecord, ownField as own } from "../../kernel/isRecord.js";

interface ArraySteps {
  readonly searched: readonly string[];
  readonly byPosition: readonly string[];
}

export type Located = ArraySteps &
  (
    | { readonly kind: "value"; readonly value: JsonValue }
    | { readonly kind: "none"; readonly reason?: string }
    | { readonly kind: "unresolved"; readonly problem: string }
  );

export const xmlParentPointer = (pointer: string): string | undefined =>
  /^(?<parent>.+)\/children\/[^/]+$/u.exec(pointer)?.groups?.parent;

export const lastSelectorOf = (pointer: string): readonly Condition[] =>
  selectorOf(
    unescapeJsonPointerToken(pointer.slice(pointer.lastIndexOf("/") + 1)),
  ) ?? [];

const INDEX = /^(?:0|[1-9][0-9]*)$/u;

export const isXmlElement = (
  value: JsonValue | null | undefined,
): value is Record<string, JsonValue> & {
  name: string;
  attributes: Record<string, JsonValue>;
  children: JsonValue[];
} =>
  isRecord(value) &&
  typeof value.name === "string" &&
  isRecord(value.attributes) &&
  Array.isArray(value.children);

export const elementText = (element: JsonValue, attribute?: string): string => {
  const parts: string[] = [];
  const pending: JsonValue[] = [element];
  for (let node = pending.pop(); node !== undefined; node = pending.pop())
    if (typeof node === "string") {
      if (attribute === undefined) parts.push(node);
    } else if (isXmlElement(node)) {
      const value =
        attribute === undefined ? undefined : own(node.attributes, attribute);
      if (typeof value === "string") parts.push(value);
      for (let index = node.children.length - 1; index >= 0; index -= 1)
        pending.push(node.children[index] ?? null);
    }
  return parts.join("");
};

const fieldOf = (member: JsonValue, { prefix, key }: Condition) => {
  if (!isRecord(member) || prefix === ">") return undefined;
  const fields = prefix === "@" ? own(member, "attributes") : member;
  const value = isRecord(fields) ? own(fields, key) : undefined;
  return typeof value === "string" ? value : undefined;
};

const textWithoutStamps = (node: JsonValue): string => {
  if (typeof node === "string") return isTimestamp(node) ? "" : node;
  if (!isRecord(node) || !Array.isArray(node.children)) return "";
  return node.children.map((child) => textWithoutStamps(child)).join("");
};

const conditionText = (child: JsonValue): string => {
  const plain = collapseWhitespace(textWithoutStamps(child));
  return plain === "" ? collapseWhitespace(elementText(child)) : plain;
};

const elementHolds = (
  element: { readonly children: readonly JsonValue[] },
  steps: readonly string[],
  value: string,
): boolean => {
  const [step = "", ...rest] = steps;
  const at = rest.length === 0 ? step.indexOf("@") : -1;
  const name = at < 0 ? step : step.slice(0, at);
  return element.children.some(
    (child) =>
      isXmlElement(child) &&
      child.name === name &&
      (rest.length > 0
        ? elementHolds(child, rest, value)
        : at < 0
          ? conditionText(child) === value
          : own(child.attributes, step.slice(at + 1)) === value),
  );
};

const holdsInside = (
  member: JsonValue,
  { key, value }: Condition,
  format: string | null | undefined,
) => {
  const steps = insideSteps(key) ?? [];
  if (format === "xml")
    return (
      isXmlElement(member) &&
      (steps.length === 1 && steps[0] === "text()"
        ? collapseWhitespace(elementText(member)) === value
        : elementHolds(member, steps, value))
    );
  let found: JsonValue | undefined = member;
  for (const step of steps)
    found = isRecord(found) ? own(found, step) : undefined;
  return found === value;
};

const selects = (
  member: JsonValue,
  conditions: readonly Condition[],
  format: string | null | undefined,
): boolean => {
  if (!isRecord(member)) return false;
  for (const condition of conditions) {
    if (condition.prefix === ">") {
      if (!holdsInside(member, condition, format)) return false;
      continue;
    }
    const fields = condition.prefix === "@" ? member.attributes : member;
    if (!isRecord(fields)) return false;
    if (fields[condition.key] !== condition.value) return false;
    if (!Object.hasOwn(fields, condition.key)) return false;
    if (condition.prefix === "@" && !Object.hasOwn(member, "attributes"))
      return false;
  }
  return true;
};

export const selectorTest = (
  selector: string,
  format: string | null | undefined,
): ((member: JsonValue) => boolean) | undefined => {
  const conditions = selectorOf(selector);
  return conditions === undefined
    ? undefined
    : (member) => selects(member, conditions, format);
};

let activePointerCache: WeakMap<object, Map<string, Located>> | undefined;
let activeSelectorCache:
  | WeakMap<
      object,
      Map<
        string,
        { readonly matches: number; readonly first: JsonValue | undefined }
      >
    >
  | undefined;

export const withPointerCache = <T>(callback: () => T): T => {
  const previous = activePointerCache;
  const previousSelectors = activeSelectorCache;
  activePointerCache = new WeakMap();
  activeSelectorCache = new WeakMap();
  try {
    return callback();
  } finally {
    activePointerCache = previous;
    activeSelectorCache = previousSelectors;
  }
};

const selectorMatches = (
  items: readonly JsonValue[],
  token: string,
  conditions: readonly Condition[],
  format: string | null | undefined,
): { readonly matches: number; readonly first: JsonValue | undefined } => {
  const cache = activeSelectorCache;
  if (cache === undefined)
    return countSelectorMatches(items, token, conditions, format);
  let byKey = cache.get(items);
  if (byKey === undefined) {
    byKey = new Map();
    cache.set(items, byKey);
  }
  const key = `${String(format)}\u0000${token}`;
  const cached = byKey.get(key);
  if (cached !== undefined) return cached;
  const found = countSelectorMatches(items, token, conditions, format);
  byKey.set(key, found);
  return found;
};

const countSelectorMatches = (
  items: readonly JsonValue[],
  _token: string,
  conditions: readonly Condition[],
  format: string | null | undefined,
): { readonly matches: number; readonly first: JsonValue | undefined } => {
  let matches = 0;
  let first: JsonValue | undefined;
  for (const item of items)
    if (selects(item, conditions, format)) {
      matches += 1;
      if (matches === 1) first = item;
    }
  return { matches, first };
};

/**
 * Follow an RFC 6901 pointer through a view, where a segment applied to an
 * array may also be a selector: `[KEY=VALUE]` one or more times, naming the one
 * member whose string field KEY equals VALUE, with `@KEY` whose `attributes`
 * hold it, as REA's XML view keeps them, or with `>PATH` that holds it up to
 * three steps inside: a child element KEY of that text, `KEY/SUB` a grandchild,
 * `KEY@ATTR` a child's attribute, or in a JSON record the string at those keys.
 * So `/root/children/[name=Object][@name=Hole]` is the `Object` element named
 * `Hole`, wherever it sits among its siblings. A step is decoded before it is
 * read as a selector, so a path's `/` is written `~1`.
 */
export const locatePointer = (
  view: JsonValue | null,
  pointer: string,
  format: string | null | undefined,
): Located => {
  const cache = activePointerCache;
  if (
    cache === undefined ||
    view === null ||
    typeof view !== "object" ||
    pointer === ""
  )
    return locatePointerUncached(view, pointer, format);
  let byKey = cache.get(view);
  if (byKey === undefined) {
    byKey = new Map();
    cache.set(view, byKey);
  }
  const key = `${String(format)}\u0000${pointer}`;
  const cached = byKey.get(key);
  if (cached !== undefined) return cached;
  const located = locatePointerUncached(view, pointer, format);
  byKey.set(key, located);
  return located;
};

const locatePointerUncached = (
  view: JsonValue | null,
  pointer: string,
  format: string | null | undefined,
): Located => {
  if (pointer === "")
    return { kind: "value", value: view, searched: [], byPosition: [] };
  let current: JsonValue = view;
  let currentFormat = format;
  const segments = pointer.slice(1).split("/");
  const steps = { searched: [] as string[], byPosition: [] as string[] };
  for (const [position, segment] of segments.entries()) {
    const token = unescapeJsonPointerToken(segment);
    if (Array.isArray(current)) {
      const array = segments
        .slice(0, position)
        .map((part) => `/${part}`)
        .join("");
      if (INDEX.test(token)) {
        const index = Number(token);
        if (index >= current.length) return { kind: "none", ...steps };
        const member = current[index] ?? null;
        if (typeof member === "object" && member !== null)
          steps.byPosition.push(array);
        current = member;
        continue;
      }
      const conditions = selectorOf(token);
      if (conditions === undefined)
        return bracketed(token)
          ? {
              kind: "unresolved",
              problem: `${token} is not a selector of the form [KEY=VALUE]`,
              ...steps,
            }
          : { kind: "none", ...steps };
      steps.searched.push(array);
      const matched = selectorMatches(
        current,
        token,
        conditions,
        currentFormat,
      );
      if (matched.matches > 1)
        return {
          kind: "unresolved",
          problem: `${token} matches ${String(matched.matches)} members, not one`,
          ...steps,
        };
      if (matched.matches === 0) {
        const reason = `${token} matches no member`;
        return position === segments.length - 1
          ? { kind: "none", reason, ...steps }
          : { kind: "unresolved", problem: reason, ...steps };
      }
      current = matched.first ?? null;
    } else if (isRecord(current) && Object.hasOwn(current, token)) {
      if (
        format === "zip" &&
        position === 2 &&
        segments[0] === "entries" &&
        token === "view"
      )
        currentFormat =
          typeof current.format === "string" ? current.format : undefined;
      current = current[token] ?? null;
    } else return { kind: "none", ...steps };
  }
  return { kind: "value", value: current, ...steps };
};

const readsChild = ({ prefix }: Condition) => prefix === ">";

const SHARED = Symbol("shared");

const normalSelector = (
  conditions: readonly Condition[],
): readonly Condition[] | undefined => {
  const byField = new Map<string, Condition>();
  for (const condition of conditions) {
    const field = `${condition.prefix}${condition.key}`;
    const seen = byField.get(field);
    if (seen !== undefined && seen.value !== condition.value) return undefined;
    byField.set(field, condition);
  }
  return [...byField.keys()]
    .sort()
    .flatMap((field) => byField.get(field) ?? []);
};

const selectedMembers = (
  items: readonly JsonValue[],
  tokens: Iterable<string>,
  format: string | null | undefined,
): ReadonlyMap<string, JsonValue> => {
  const selected = new Map<string, JsonValue>();
  const groups = new Map<
    string,
    { conditions: readonly Condition[]; wanted: Map<string, string[]> }
  >();
  for (const token of [...tokens]) {
    if (INDEX.test(token)) continue;
    const parsed = selectorOf(token);
    if (parsed === undefined) continue;
    if (parsed.some(readsChild)) {
      const matched = items.filter((item) => selects(item, parsed, format));
      if (matched.length === 1) selected.set(token, matched[0] ?? null);
      continue;
    }
    const conditions = normalSelector(parsed);
    if (conditions === undefined) continue;
    const fields = JSON.stringify(
      conditions.map(({ prefix, key }) => [prefix, key]),
    );
    const values = JSON.stringify(conditions.map(({ value }) => value));
    const group = groups.get(fields) ?? { conditions, wanted: new Map() };
    groups.set(fields, group);
    appendToMapList(group.wanted, values, token);
  }
  for (const { conditions, wanted } of groups.values()) {
    const found = new Map<string, JsonValue | typeof SHARED>();
    for (const item of items) {
      const values = conditions.map((condition) => fieldOf(item, condition));
      if (values.some((value) => value === undefined)) continue;
      const key = JSON.stringify(values);
      if (wanted.has(key)) found.set(key, found.has(key) ? SHARED : item);
    }
    for (const [key, member] of found)
      if (member !== SHARED)
        for (const token of wanted.get(key) ?? []) selected.set(token, member);
  }
  return selected;
};

export const memberLookup = (
  value: JsonValue | undefined,
  tokens: Iterable<string>,
  format: string | null | undefined,
): ((token: string) => JsonValue | undefined) => {
  if (!Array.isArray(value))
    return (token) => (isRecord(value) ? own(value, token) : undefined);
  const selected = selectedMembers(value, tokens, format);
  return (token) =>
    INDEX.test(token) ? value[Number(token)] : selected.get(token);
};

export const resolvePointer = (
  view: JsonValue | null,
  pointer: string,
  format: string | null | undefined,
): JsonValue | undefined => {
  const located = locatePointer(view, pointer, format);
  return located.kind === "value" ? located.value : undefined;
};
