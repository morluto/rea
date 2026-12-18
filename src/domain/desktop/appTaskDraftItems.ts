import type { JsonValue } from "../jsonValue.js";
import { collapseWhitespace, type DesktopTaskCheckInput } from "./appTask.js";
import { isStamp } from "./appTaskDraftNoise.js";
import {
  elementText,
  isXmlElement,
  resolvePointer,
  xmlParentPointer,
} from "./viewPointer.js";

const MIN_TEXT = 3;
const MAX_KEPT = 4;

const checkable = (text: string, chars: number): boolean =>
  text.length >= MIN_TEXT &&
  text.length <= chars &&
  !isStamp(text) &&
  !text.includes("][");

const NUMBER = /^-?\d+(?:\.\d+)?$/u;

const placed = (element: JsonValue | undefined) =>
  isXmlElement(element) &&
  ["x", "y"].every((key) => NUMBER.test(String(element.attributes[key] ?? "")));

const TEXT_RUN = /^(?:tspan|span)$/iu;

interface SiblingTexts {
  readonly text: string;
  readonly index: number;
  readonly element: JsonValue;
}

interface PlacedSiblings {
  readonly placed: number;
  readonly indexed: readonly (readonly [JsonValue, number])[];
  readonly indices: Map<JsonValue, number>;
  texts: readonly SiblingTexts[] | undefined;
  textSet: ReadonlySet<string> | undefined;
}

const siblingCache = new WeakMap<
  readonly JsonValue[],
  Map<string, PlacedSiblings>
>();

const placedSiblingsOf = (
  list: readonly JsonValue[],
  name: string,
): PlacedSiblings => {
  let byName = siblingCache.get(list);
  if (byName === undefined) {
    byName = new Map();
    siblingCache.set(list, byName);
  }
  const known = byName.get(name);
  if (known !== undefined) return known;
  const indexed: (readonly [JsonValue, number])[] = [];
  const indices = new Map<JsonValue, number>();
  let placedCount = 0;
  for (const [index, sibling] of list.entries())
    if (isXmlElement(sibling) && sibling.name === name) {
      if (placed(sibling)) placedCount += 1;
      indexed.push([sibling, index]);
      if (!indices.has(sibling)) indices.set(sibling, index);
    }
  const result: PlacedSiblings = {
    placed: placedCount,
    indexed,
    indices,
    texts: undefined,
    textSet: undefined,
  };
  byName.set(name, result);
  return result;
};

const placedTexts = (siblings: PlacedSiblings): readonly SiblingTexts[] =>
  (siblings.texts ??= siblings.indexed.map(([element, index]) => ({
    text: collapseWhitespace(elementText(element)),
    index,
    element,
  })));

const EMPTY_TEXTS: ReadonlySet<string> = new Set();

const siblingTextSet = (siblings: PlacedSiblings): ReadonlySet<string> =>
  (siblings.textSet ??= new Set(
    placedTexts(siblings).map(({ text }) => text),
  ));

export const isPlacedItem = (
  view: JsonValue | null,
  pointer: string,
): boolean => {
  const element = resolvePointer(view, pointer, "xml");
  const local = isXmlElement(element)
    ? (element.name.split(":").at(-1) ?? element.name)
    : "";
  if (TEXT_RUN.test(local) || !isXmlElement(element) || !placed(element))
    return false;
  const owner = xmlParentPointer(pointer);
  const list =
    owner === undefined
      ? undefined
      : resolvePointer(view, `${owner}/children`, "xml");
  return Array.isArray(list) && placedSiblingsOf(list, element.name).placed > 1;
};

export interface ItemContext {
  readonly file: string;
  readonly ends: {
    readonly baseline: JsonValue | null;
    readonly final: JsonValue | null;
  };
  readonly name: (pointer: string) => string | undefined;
  readonly chars: number;
}

const siblingTexts = (
  list: JsonValue | undefined,
  item: JsonValue & { readonly name: string },
) =>
  !Array.isArray(list)
    ? []
    : placedTexts(placedSiblingsOf(list, item.name)).filter(
        ({ element }) => element !== item,
      );

export const placedItemCheck = (
  context: ItemContext,
  pointer: string,
):
  | {
      readonly element: string;
      readonly check: DesktopTaskCheckInput;
      readonly guards: readonly DesktopTaskCheckInput[];
    }
  | undefined => {
  const { ends, file } = context;
  const owner = xmlParentPointer(pointer);
  const at = owner === undefined ? undefined : context.name(owner);
  const item = resolvePointer(ends.final, pointer, "xml");
  const value = isXmlElement(item) ? collapseWhitespace(elementText(item)) : "";
  const seed =
    at === undefined ? undefined : resolvePointer(ends.baseline, at, "xml");
  if (
    owner === undefined ||
    at === undefined ||
    !isXmlElement(item) ||
    !isXmlElement(seed) ||
    !checkable(value, context.chars)
  )
    return undefined;
  const children = `${owner}/children`;
  const baseline = resolvePointer(ends.baseline, children, "xml");
  const prior = Array.isArray(baseline)
    ? placedSiblingsOf(baseline, item.name)
    : undefined;
  const kept =
    prior === undefined
      ? EMPTY_TEXTS
      : prior.indices.has(item)
        ? new Set(
            placedTexts(prior)
              .filter(({ element }) => element !== item)
              .map(({ text }) => text),
          )
        : siblingTextSet(prior);
  if (kept.has(value)) return undefined;
  const list = resolvePointer(ends.final, children, "xml");
  const here = Array.isArray(list)
    ? (placedSiblingsOf(list, item.name).indices.get(item) ?? -1)
    : 0;
  const textCheck = (text: string): DesktopTaskCheckInput => ({
    kind: "member_count",
    file,
    pointer: `${at}/children`,
    matching: `[name=${item.name}][>text()=${text}]`,
    at_least: 1,
  });
  const guards = siblingTexts(list, item)
    .filter(({ text }) => kept.has(text) && checkable(text, context.chars))
    .toSorted(
      (left, right) =>
        Math.abs(left.index - here) - Math.abs(right.index - here),
    )
    // generation-cap: nearby items kept to build a suggestion
    .slice(0, MAX_KEPT)
    .toSorted((left, right) => left.index - right.index)
    .map(({ text }) => textCheck(text));
  return { element: pointer, check: textCheck(value), guards };
};
