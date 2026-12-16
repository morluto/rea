import { escapeJsonPointerToken } from "../jsonPointer.js";
import type { JsonValue } from "../jsonValue.js";
import { collapseWhitespace, type DesktopTaskCheckInput } from "./appTask.js";
import {
  holdsSplitDate,
  isBookkeeping,
  isStamp,
  isVolatileValue,
} from "./appTaskDraftNoise.js";
import { isPlacedItem, placedItemCheck } from "./appTaskDraftItems.js";
import { valueEqualsCheck } from "./appTaskDraftScalars.js";
import { outermostBy } from "./appTaskDraftSteps.js";
import { rankAttributes } from "./attributeRank.js";
import type { DesktopStateDifference } from "./stateChanges.js";
import {
  elementText,
  isXmlElement,
  lastSelectorOf,
  resolvePointer,
  xmlParentPointer,
} from "./viewPointer.js";

type Listed = Pick<DesktopStateDifference, "added" | "changed" | "removed">;

interface Ends {
  readonly baseline: JsonValue | null;
  readonly final: JsonValue | null;
}

export interface TextPlacement {
  readonly inTree: (pointer: string) => boolean;
  readonly name: (pointer: string) => string | undefined;
  readonly limit: { readonly suggestions: number; readonly chars: number };
  readonly noise: (pointer: string) => boolean;
}

export interface WholeTextSuggestions {
  readonly suggestions: readonly DesktopTaskCheckInput[];
  readonly guards: readonly DesktopTaskCheckInput[];
  readonly long: readonly string[];
  readonly covers: (pointer: string) => boolean;
}

const isWhitespace = (text: string) => /^[ \t\r\n]*$/u.test(text);

const ownerOf = (pointer: string): string | undefined => {
  const segments = pointer.split("/");
  if (segments.at(-2) === "attributes") return segments.slice(0, -2).join("/");
  const last = segments.at(-1);
  return last === "attributes" || last === "name"
    ? segments.slice(0, -1).join("/")
    : undefined;
};

const holdsText = (value: JsonValue | undefined): boolean =>
  isXmlElement(value) &&
  value.children.some(
    (child) => typeof child === "string" && !isWhitespace(child),
  );

const parentBelowRoot = (pointer: string): string | undefined => {
  const parent = xmlParentPointer(pointer);
  return parent === undefined || xmlParentPointer(parent) === undefined
    ? undefined
    : parent;
};

const isIdentifier = (key: string) => /^(?:[^:]*:)?x?id$/iu.test(key);

const textlessAt = (pointer: string, ends: Ends) =>
  [ends.baseline, ends.final].some((view) => {
    const value = resolvePointer(view, pointer, "xml");
    return isXmlElement(value) && elementText(value) === "";
  });

const keptAt = (element: string, ends: Ends) =>
  [ends.baseline, ends.final].every((view) =>
    isXmlElement(resolvePointer(view, element, "xml")),
  );

const mixedAt = (element: string, ends: Ends) =>
  [ends.baseline, ends.final].some((view) =>
    holdsText(resolvePointer(view, element, "xml")),
  );

interface Candidate {
  readonly element: string;
  readonly pointer: string;
  readonly identifier: boolean;
}

const directCandidate = (element: string): Candidate => ({
  element,
  pointer: element,
  identifier: false,
});

const byOwnAttribute = (element: string, ends: Ends): Candidate | undefined => {
  const parent = xmlParentPointer(element);
  const before = resolvePointer(ends.baseline, element, "xml");
  const after = resolvePointer(ends.final, element, "xml");
  if (parent === undefined || !isXmlElement(before) || !isXmlElement(after))
    return undefined;
  const attributes = after.attributes;
  const keys = Object.keys(attributes);
  for (const key of [
    ...keys.filter(isIdentifier),
    ...rankAttributes(
      keys
        .filter((key) => !isIdentifier(key))
        .map((key) => {
          const value = attributes[key];
          return { key, value: typeof value === "string" ? value : "" };
        }),
    ).map(({ key }) => key),
  ]) {
    const value = attributes[key];
    if (
      typeof value !== "string" ||
      before.attributes[key] !== value ||
      /[=[\]]/u.test(key) ||
      value.includes("][") ||
      isStamp(value)
    )
      continue;
    const selector = `[name=${after.name}][@${key}=${value}]`;
    const pointer = `${parent}/children/${escapeJsonPointerToken(selector)}`;
    if (
      resolvePointer(ends.baseline, pointer, "xml") === before &&
      resolvePointer(ends.final, pointer, "xml") === after
    )
      return { element, pointer, identifier: isIdentifier(key) };
  }
  return undefined;
};

const isField = (pointer: string, ends: Ends) => {
  const parent = xmlParentPointer(pointer);
  const tag = /^\[name=(?<tag>[^\]]+)\]$/u.exec(pointer.split("/").at(-1) ?? "")
    ?.groups?.tag;
  return (
    parent !== undefined &&
    tag !== undefined &&
    [ends.baseline, ends.final].every((view) => {
      const record = resolvePointer(view, parent, "xml");
      const fields = isXmlElement(record)
        ? record.children.filter(isXmlElement)
        : [];
      return (
        holdsFields(record) &&
        fields.filter((field) => elementText(field).trim() !== "").length > 1 &&
        fields.filter(({ name }) => name === tag).length === 1
      );
    })
  );
};

const MAX_TAG_CLIMB = 3;
const RUN_TAG = /^(?:a|b|c|em|i|span|strong|tspan|u)$/u;

const localName = (name: string) => name.split(":").at(-1) ?? name;

const tagOf = (pointer: string) =>
  localName(
    /\[name=(?<name>[^\][]+)/u.exec(pointer.split("/").at(-1) ?? "")?.groups
      ?.name ?? "",
  );

const withoutRuns = (
  chain: readonly string[],
  noisy: (element: string) => boolean,
): Candidate[] => {
  const clean = chain.filter((element) => !noisy(element));
  const content = clean.filter((element) => !RUN_TAG.test(tagOf(element)));
  return (content.length > 0 ? content : clean).map(directCandidate);
};

export const holdsNoisyText = (
  value: JsonValue | undefined,
  bookkeeping = false,
): boolean => {
  if (typeof value === "string") {
    const text = value.trim();
    return (
      text.length > 0 && (isStamp(text) || isVolatileValue(text, bookkeeping))
    );
  }
  return (
    isXmlElement(value) &&
    value.children.some((child) =>
      holdsNoisyText(child, bookkeeping || isBookkeeping(value)),
    )
  );
};

const outsideRuns = (pointer: string, ends: Ends): readonly Candidate[] => {
  const noisy = (element: string) =>
    holdsNoisyText(resolvePointer(ends.final, element, "xml"));
  let current = pointer;
  for (
    let parent = xmlParentPointer(current);
    parent !== undefined && mixedAt(parent, ends);
    parent = xmlParentPointer(current)
  )
    current = parent;
  if (isField(current, ends)) return [directCandidate(current)];
  const passed: string[] = [];
  let named = current;
  let conditions = lastSelectorOf(named);
  let byAttribute = conditions.some(({ prefix }) => prefix === "@");
  while (!byAttribute) {
    const parent = parentBelowRoot(named);
    passed.push(named);
    if (parent === undefined) break;
    named = parent;
    conditions = lastSelectorOf(named);
    byAttribute = conditions.some(({ prefix }) => prefix === "@");
  }
  const ancestor = byAttribute ? named : xmlParentPointer(named);
  if (ancestor !== undefined && noisy(ancestor)) {
    const narrower = withoutRuns(passed, noisy);
    if (narrower.length > 0) return narrower;
  }
  if (!byAttribute)
    // generation-cap: ancestor tags climbed to name an element
    return passed.slice(0, 1 + MAX_TAG_CLIMB).map(directCandidate);
  const ranked = [
    {
      element: named,
      pointer: named,
      identifier: conditions.some(
        ({ prefix, key }) => prefix === "@" && isIdentifier(key),
      ),
    },
    ...passed
      .toReversed()
      .flatMap((element) => byOwnAttribute(element, ends) ?? []),
  ];
  return [
    ...ranked.filter(({ identifier }) => identifier),
    ...ranked.filter(({ identifier }) => !identifier),
  ];
};

const abovePosition = (pointer: string, ends: Ends): readonly Candidate[] => {
  const segments = pointer.split("/");
  const step = segments.findIndex(
    (segment, index) =>
      segments[index - 1] === "children" && /^\d+$/u.test(segment),
  );
  if (step < 0) return [];
  const element = segments.slice(0, step - 1).join("/");
  if (xmlParentPointer(element) === undefined) return [];
  const own = byOwnAttribute(element, ends);
  return [...(own === undefined ? [] : [own]), directCandidate(element)];
};

const TEXT_TAG = /^(?:p|h|h[1-6]|para|simpara|li|text|tspan|span|a)$/u;

const INLINE_TAG =
  /^(?:b|i|u|s|em|strong|bold|italic|underline|strikethrough|emphasis|span|a|code|sub|sup|small|big|mark|font|tt|monospace|highlight|link)$/u;
const INLINE_PREFIX = /^(?:size|link):/u;

const isInline = (name: string) =>
  INLINE_PREFIX.test(name) || INLINE_TAG.test(localName(name).toLowerCase());

export const holdsFields = (value: JsonValue | undefined): boolean =>
  isXmlElement(value) &&
  value.children.every(
    (child) =>
      isXmlElement(child) || (typeof child === "string" && isWhitespace(child)),
  ) &&
  !TEXT_TAG.test(localName(value.name)) &&
  value.children.some(
    (child) => isXmlElement(child) && !isInline(child.name),
  ) &&
  !value.children.some((child) => {
    const text = isXmlElement(child) ? elementText(child) : "";
    return /^[ \t]+\S|\S[ \t]+$/u.test(text);
  });

export const isFieldRecordList = (children: readonly JsonValue[]): boolean => {
  const records = children.filter(isXmlElement);
  const first = records[0];
  return (
    first !== undefined &&
    records.every((record) => record.name === first.name && holdsFields(record))
  );
};

const inText = (view: JsonValue | null, pointer: string): boolean => {
  for (
    let parent = xmlParentPointer(pointer);
    parent !== undefined;
    parent = xmlParentPointer(parent)
  ) {
    const element = resolvePointer(view, parent, "xml");
    if (isXmlElement(element) && TEXT_TAG.test(localName(element.name)))
      return true;
  }
  return false;
};

export const isRecordAt = (
  view: JsonValue | null,
  pointer: string,
  value: JsonValue | undefined,
): boolean => holdsFields(value) && !inText(view, pointer);

const listOf = (
  holder: string,
  pointer: string,
  element: JsonValue,
  ends: Ends,
) => {
  if (
    !isXmlElement(element) ||
    !isRecordAt(ends.final, pointer, element) ||
    !isRecordAt(ends.baseline, pointer, element) ||
    mixedAt(holder, ends)
  )
    return false;
  const like = (view: JsonValue | null) => {
    const list = resolvePointer(view, holder, "xml");
    return isXmlElement(list)
      ? list.children.flatMap((child) =>
          isXmlElement(child) &&
          child !== element &&
          child.name === element.name
            ? [elementText(child)]
            : [],
        )
      : [];
  };
  const before = new Set(like(ends.baseline));
  return like(ends.final).some(
    (text) => !isWhitespace(text) && before.has(text),
  );
};

const keptAncestor = (pointer: string, ends: Ends): string | undefined => {
  let parent = xmlParentPointer(pointer);
  while (parent !== undefined && !keptAt(parent, ends))
    parent = xmlParentPointer(parent);
  return parent === undefined ||
    (xmlParentPointer(parent) === undefined && !mixedAt(parent, ends))
    ? undefined
    : parent;
};

const textHolder = (
  pointer: string,
  element: JsonValue,
  ends: Ends,
  removed: boolean,
) => {
  const kept = keptAncestor(pointer, ends);
  const unnamed = removed && /^\d+$/u.test(pointer.split("/").at(-1) ?? "");
  const listed =
    kept !== undefined && !unnamed && listOf(kept, pointer, element, ends);
  return { holder: listed ? undefined : kept, listed };
};

interface Placed {
  readonly element: string;
  readonly check: DesktopTaskCheckInput;
  readonly guards?: readonly DesktopTaskCheckInput[];
}

interface TextContext {
  readonly file: string;
  readonly ends: Ends;
  readonly place: TextPlacement;
}

const isLaidOutLine = (value: string) =>
  /[\r\n]/u.test(value) && !/[\r\n]/u.test(value.trim());

export const wholeTextCheck = (
  file: string,
  pointer: string,
  value: string,
  before: string | undefined,
): DesktopTaskCheckInput => {
  const comparable = isLaidOutLine(value) ? value.trim() : value;
  const earlier =
    before !== undefined && isLaidOutLine(before) ? before.trim() : before;
  const numeric = valueEqualsCheck(file, pointer, comparable, earlier);
  if ("tolerance" in numeric) return numeric;
  const laidOut = isLaidOutLine(value)
    ? { value: collapseWhitespace(value), normalize_whitespace: true }
    : { value };
  return { kind: "text_equals", file, pointer, ...laidOut };
};

const candidateAt = (
  { ends, place }: TextContext,
  { pointer: named }: Candidate,
) => {
  const pointer = place.name(named);
  const now =
    pointer === undefined
      ? undefined
      : resolvePointer(ends.final, pointer, "xml");
  return pointer === undefined || !isXmlElement(now)
    ? undefined
    : { pointer, now };
};

const textCheck = (
  context: TextContext,
  candidate: Candidate,
  added: boolean,
): Placed | undefined => {
  const found = candidateAt(context, candidate);
  if (found === undefined) return undefined;
  const { pointer, now } = found;
  const before = resolvePointer(context.ends.baseline, pointer, "xml");
  if (!added && !isXmlElement(before)) return undefined;
  if (holdsNoisyText(now)) return undefined;
  const value = elementText(now);
  const old = isXmlElement(before) ? elementText(before) : undefined;
  const relaidOut =
    old !== undefined &&
    isLaidOutLine(value) &&
    collapseWhitespace(old) === collapseWhitespace(value);
  return value !== old &&
    !relaidOut &&
    value.length <= context.place.limit.chars &&
    !isStamp(value) &&
    !holdsSplitDate(context.ends.final, pointer)
    ? {
        element: candidate.element,
        check: wholeTextCheck(context.file, pointer, value, old),
      }
    : undefined;
};

const tooLong = (context: TextContext, candidate: Candidate) => {
  const found = candidateAt(context, candidate);
  return (
    found !== undefined &&
    elementText(found.now).length > context.place.limit.chars
  );
};

const textHolders = (change: Listed, ends: Ends, place: TextPlacement) => {
  const holders = new Set<string>();
  const added = new Map<string, string | undefined>();
  const items: string[] = [];
  const note = (
    pointer: string,
    view: JsonValue | null,
    how: "changed" | "added" | "removed",
  ) => {
    const value = resolvePointer(view, pointer, "xml");
    const parent = xmlParentPointer(pointer);
    if (place.noise(pointer)) return;
    if (typeof value === "string") {
      if (
        parent !== undefined &&
        !isWhitespace(value) &&
        !isStamp(value) &&
        place.inTree(parent)
      )
        holders.add(parent);
    } else if (
      isXmlElement(value) &&
      !isWhitespace(elementText(value)) &&
      place.inTree(pointer)
    ) {
      if (isPlacedItem(view, pointer)) {
        if (how === "added") items.push(pointer);
        return;
      }
      const { holder, listed } = textHolder(
        pointer,
        value,
        ends,
        how === "removed",
      );
      if (holder !== undefined) holders.add(holder);
      if (how === "added" && !listed) added.set(pointer, holder);
    }
  };
  for (const pointer of change.changed) {
    note(pointer, ends.final, "changed");
    note(pointer, ends.baseline, "changed");
  }
  for (const pointer of change.added) note(pointer, ends.final, "added");
  for (const pointer of change.removed) note(pointer, ends.baseline, "removed");
  return { holders, added, items };
};

export const wholeTextSuggestions = (
  file: string,
  change: Listed,
  ends: Ends,
  place: TextPlacement,
): WholeTextSuggestions => {
  const { holders, added, items } = textHolders(change, ends, place);
  const context = { file, ends, place };
  const checks = new Map<string, Placed | undefined>();
  const check = (candidate: Candidate) => {
    if (!checks.has(candidate.element))
      checks.set(candidate.element, textCheck(context, candidate, false));
    return checks.get(candidate.element);
  };
  const climbs = new Map<string, Placed | undefined>();
  const long = new Set<string>();
  const climb = (holder: string) => {
    if (!climbs.has(holder)) {
      const candidates = [
        ...outsideRuns(holder, ends),
        ...abovePosition(holder, ends),
      ];
      const found = candidates.find(
        (candidate) => check(candidate) !== undefined,
      );
      if (
        found === undefined &&
        candidates.some((candidate) => tooLong(context, candidate))
      )
        long.add(holder);
      climbs.set(holder, found === undefined ? undefined : check(found));
    }
    return climbs.get(holder);
  };
  const placed: Placed[] = [];
  const keep = (found: Placed | undefined) => {
    if (found !== undefined && !placed.includes(found)) placed.push(found);
  };
  for (const holder of holders) keep(climb(holder));
  for (const item of items)
    keep(
      placedItemCheck(
        { file, ends, name: place.name, chars: place.limit.chars },
        item,
      ),
    );
  for (const [element, holder] of added)
    if (holder === undefined || climb(holder) === undefined)
      keep(textCheck(context, directCandidate(element), true));
  const suggested = outermostBy(placed, ({ element }) => element).slice(
    0,
    place.limit.suggestions,
  );
  return {
    suggestions: suggested.map(({ check }) => check),
    guards: suggested.flatMap(({ guards }) => guards ?? []),
    long: [...long],
    covers: (pointer) => {
      if (
        !suggested.some(
          ({ element }) =>
            pointer === element || pointer.startsWith(`${element}/children/`),
        )
      )
        return false;
      if (textlessAt(pointer, ends)) return false;
      const owner = ownerOf(pointer);
      return owner === undefined || !keptAt(owner, ends);
    },
  };
};
