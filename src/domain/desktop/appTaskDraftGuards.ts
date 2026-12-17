import {
  escapeJsonPointerToken,
  unescapeJsonPointerToken,
} from "../jsonPointer.js";
import { equalJsonValues, type JsonValue } from "../jsonValue.js";
import { collapseWhitespace, type DesktopTaskCheckInput } from "./appTask.js";
import { holdsSplitDate, isCoordinates, isStamp } from "./appTaskDraftNoise.js";
import { holdsNoisyText } from "./appTaskDraftText.js";
import { decimalOf, valueEqualsCheck } from "./appTaskDraftScalars.js";
import {
  isIdentifyingAttribute,
  isNameLikeKey,
  isPlaceholder,
  isSaveNumberedId,
  rankAttributes,
} from "./attributeRank.js";
import { holdsTagOnly, pairMembers } from "./memberPairing.js";
import {
  listSteps,
  recordOfField,
  type ListStep,
} from "./appTaskDraftSteps.js";
import { numberedAttributes } from "./positionalKeys.js";
import { elementText, isXmlElement, resolvePointer } from "./viewPointer.js";
import { selectorOf, spellCondition, type Condition } from "./viewSelector.js";
import { childConditions } from "./selectorCandidates.js";
import { attributesOf } from "./compactValue.js";

type Suggestion = DesktopTaskCheckInput;

export const MAX_GUARDS = 4;
export const MAX_GUARDS_PER_CHECK = 2;
export const MAX_SIBLINGS_READ = 16;

export interface GuardContext {
  readonly file: string;
  readonly ends: {
    readonly baseline: JsonValue | null;
    readonly final: JsonValue | null;
  };
  readonly named: (view: JsonValue | null, pointer: string) => boolean;
  readonly noisy: (pointer: string) => boolean;
  readonly chars: number;
}

const guardAt = (
  context: GuardContext,
  check: Suggestion,
  pointer: string,
): Suggestion | undefined => {
  const { ends, file } = context;
  if (
    context.noisy(pointer) ||
    !context.named(ends.baseline, pointer) ||
    !context.named(ends.final, pointer)
  )
    return undefined;
  const before = resolvePointer(ends.baseline, pointer, "xml");
  const after = resolvePointer(ends.final, pointer, "xml");
  if (before === undefined || after === undefined) return undefined;
  const textCheck = check.kind === "text_equals";
  const numericCheck = check.kind === "value_equals" && "tolerance" in check;
  if (
    (textCheck || numericCheck) &&
    isXmlElement(before) &&
    isXmlElement(after)
  ) {
    const attribute = textCheck ? check.text_attribute : undefined;
    const collapsed = textCheck && check.normalize_whitespace === true;
    const read = (element: JsonValue) => {
      const text = elementText(element, attribute);
      return collapsed ? collapseWhitespace(text) : text;
    };
    const value = read(before);
    if (
      value.trim() === "" ||
      value !== read(after) ||
      (numericCheck
        ? value.length > context.chars
        : !(value.length <= context.chars)) ||
      (attribute === undefined &&
        (holdsNoisyText(before) ||
          holdsNoisyText(after) ||
          holdsSplitDate(ends.baseline, pointer) ||
          holdsSplitDate(ends.final, pointer))) ||
      isStamp(value)
    )
      return undefined;
    return numericCheck && decimalOf(value) !== undefined
      ? valueEqualsCheck(file, pointer, value)
      : {
          kind: "text_equals",
          file,
          pointer,
          value,
          ...(attribute === undefined ? {} : { text_attribute: attribute }),
          ...(collapsed ? { normalize_whitespace: true } : {}),
        };
  }
  if (textCheck) return undefined;
  return typeof before !== "object" &&
    equalJsonValues(before, after) &&
    !isStamp(before) &&
    (typeof before !== "string" || before.length <= context.chars)
    ? valueEqualsCheck(file, pointer, before)
    : undefined;
};

interface Sibling {
  readonly member: string;
  readonly element: Record<string, JsonValue>;
}

const sharing = (
  member: Record<string, JsonValue>,
  likes: readonly JsonValue[],
  key: string,
) => {
  const own = attributesOf(member);
  const selected = new Set(
    (selectorOf(unescapeJsonPointerToken(key)) ?? []).map(
      ({ key: name }) => name,
    ),
  );
  const varying = Object.keys(own).filter(
    (key) =>
      (selected.has(key) || /type$/iu.test(key)) &&
      new Set(
        [member, ...likes].map((item) =>
          isXmlElement(item) ? item.attributes[key] : undefined,
        ),
      ).size > 1,
  );
  return (item: JsonValue) =>
    isXmlElement(item)
      ? varying.filter((key) => item.attributes[key] === own[key]).length
      : 0;
};

export const rankSiblings = (
  likes: readonly { item: JsonValue; index: number }[],
  at: number,
  shares: (item: JsonValue) => number,
) => {
  const ranked = likes.map(({ item, index }) => ({
    index,
    score: shares(item),
  }));
  ranked.sort(
    (left, right) =>
      right.score - left.score ||
      Math.abs(left.index - at) - Math.abs(right.index - at) ||
      left.index - right.index,
  );
  return ranked;
};

type PairingMemo = Map<string, ReturnType<typeof pairMembers>>;

const siblingsOf = (
  context: GuardContext,
  step: ReturnType<typeof listSteps>[number],
  pairings: PairingMemo,
): { readonly siblings: Sibling[]; readonly all: JsonValue[] } => {
  const newer = resolvePointer(context.ends.final, step.list, "xml");
  const older = resolvePointer(context.ends.baseline, step.list, "xml");
  const member = resolvePointer(
    context.ends.final,
    `${step.list}/${step.member}`,
    "xml",
  );
  if (!Array.isArray(newer) || !Array.isArray(older) || !isXmlElement(member))
    return { siblings: [], all: [] };
  const at = newer.indexOf(member);
  const likes = newer
    .map((item, index) => ({ item, index }))
    .filter(
      ({ item, index }) =>
        index !== at && isXmlElement(item) && item.name === member.name,
    );
  const shares = sharing(
    member,
    likes.map(({ item }) => item),
    step.member,
  );
  const ranked = rankSiblings(likes, at, shares);
  const all = older.filter(
    (item) => isXmlElement(item) && item.name === member.name,
  );
  if (likes.length === 0) return { siblings: [], all };
  let pairing = pairings.get(step.list);
  if (pairing === undefined) {
    pairing = pairMembers(newer, older, holdsTagOnly(step.list), "xml");
    pairings.set(step.list, pairing);
  }
  return {
    siblings: ranked.flatMap(({ index }) => {
      const key = pairing.newer.keys[index];
      const partner = pairing.newer.partners[index];
      const element = partner === undefined ? undefined : older[partner];
      return key === undefined ||
        /^\d+$/u.test(key) ||
        partner === undefined ||
        pairing.older.keys[partner] !== key ||
        !isXmlElement(element)
        ? []
        : [{ member: escapeJsonPointerToken(key), element }];
    }),
    all,
  };
};

const conditionsOf = (member: string) =>
  selectorOf(unescapeJsonPointerToken(member)) ?? [];

const attributeRead = (rest: readonly string[]) =>
  rest.length === 2 && rest[0] === "attributes"
    ? unescapeJsonPointerToken(rest[1] ?? "")
    : undefined;

const readAt = (sibling: Sibling, rest: readonly string[]) => {
  const value =
    rest.length === 0
      ? sibling.element
      : resolvePointer(sibling.element, `/${rest.join("/")}`, "xml");
  return (
    isXmlElement(value)
      ? elementText(value)
      : typeof value === "string"
        ? value
        : ""
  ).trim();
};

const selectsByRead = (
  condition: Condition,
  read: string | undefined,
  text: string,
) =>
  condition.prefix !== "" &&
  ((condition.prefix === "@" && condition.key === read) ||
    condition.value === text ||
    (text.length >= 3 &&
      /\p{L}/u.test(text) &&
      condition.value.includes(text)));

const readsSelector = (sibling: Sibling, rest: readonly string[]) => {
  const [read, text] = [attributeRead(rest), readAt(sibling, rest)];
  return conditionsOf(sibling.member).some((condition) =>
    selectsByRead(condition, read, text),
  );
};

const rekeyed = (
  context: GuardContext,
  step: ListStep,
  sibling: Sibling,
): Sibling | undefined => {
  const { element } = sibling;
  const tag = typeof element.name === "string" ? element.name : "";
  const [read, text] = [attributeRead(step.rest), readAt(sibling, step.rest)];
  const attributes = Object.entries(attributesOf(element)).flatMap(
    ([key, value]) =>
      typeof value === "string" &&
      (isIdentifyingAttribute(key) || isNameLikeKey(key)) &&
      !/[=[\]]/u.test(key) &&
      !value.includes("][") &&
      !isStamp(value) &&
      !isPlaceholder(value) &&
      !isSaveNumberedId(key, value)
        ? [{ prefix: "@" as const, key, value }]
        : [],
  );
  const candidates = [
    ...attributes.filter(({ key }) => isIdentifyingAttribute(key)),
    ...attributes.filter(({ key }) => !isIdentifyingAttribute(key)),
    ...childConditions(element).flatMap((spelled) => selectorOf(spelled) ?? []),
  ].filter((condition) => !selectsByRead(condition, read, text));
  const at = (member: string, view: JsonValue | null) =>
    resolvePointer(view, `${step.list}/${member}`, "xml");
  const end = at(sibling.member, context.ends.final);
  for (const condition of candidates) {
    const member = escapeJsonPointerToken(
      `[name=${tag}]${spellCondition(condition)}`,
    );
    if (
      at(member, context.ends.baseline) === element &&
      at(member, context.ends.final) === end
    )
      return { member, element };
  }
  return undefined;
};

const variesAmong = (all: readonly JsonValue[]) => {
  const known = new Map<string, boolean>();
  return (rest: readonly string[]): boolean => {
    const pointer = `/${rest.join("/")}`;
    const varied =
      known.get(pointer) ??
      new Set(
        all.map((item) =>
          JSON.stringify(resolvePointer(item, pointer, "xml") ?? null),
        ),
      ).size > 1;
    known.set(pointer, varied);
    return varied;
  };
};

const guardField = (
  sibling: Sibling,
  {
    numbered,
    varies,
  }: {
    readonly numbered: (name: string) => ReadonlySet<string>;
    readonly varies: (rest: readonly string[]) => boolean;
  },
  rest: readonly string[],
) => {
  const own = !readsSelector(sibling, rest);
  if (rest.length > 0 && varies(rest) && own) return rest;
  const selected = new Set(
    conditionsOf(sibling.member)
      .filter(({ prefix }) => prefix === "@")
      .map(({ key }) => key),
  );
  const numberedKeys = numbered(String(sibling.element.name));
  const [best] = rankAttributes(
    Object.entries(attributesOf(sibling.element)).flatMap(([key, value]) =>
      typeof value === "string" &&
      !selected.has(key) &&
      !isIdentifyingAttribute(key) &&
      !isStamp(value) &&
      !numberedKeys.has(key) &&
      varies(["attributes", escapeJsonPointerToken(key)])
        ? [{ key, value }]
        : [],
    ),
  );
  if (best !== undefined)
    return ["attributes", escapeJsonPointerToken(best.key)];
  return own ? rest : undefined;
};

const siblingGuard = (
  context: GuardContext,
  check: Suggestion,
  place: {
    readonly step: ReturnType<typeof listSteps>[number];
    readonly numbered: (name: string) => ReadonlySet<string>;
    readonly varies: (rest: readonly string[]) => boolean;
  },
  selected: Sibling,
): Suggestion | undefined => {
  const { step } = place;
  const sibling = readsSelector(selected, step.rest)
    ? (rekeyed(context, step, selected) ?? selected)
    : selected;
  const field =
    check.kind === "value_equals" &&
    "tolerance" in check &&
    step.rest.length === 0
      ? []
      : check.kind === "text_equals"
        ? step.rest
        : guardField(sibling, place, step.rest);
  return field === undefined || readsSelector(sibling, field)
    ? undefined
    : guardAt(context, check, [step.list, sibling.member, ...field].join("/"));
};

type Step = ListStep;

const guardSteps = (context: GuardContext, pointer: string): Step[] => {
  const steps = listSteps(pointer);
  return steps.flatMap((step, index) => {
    const outer = recordOfField(
      context.ends.final,
      step,
      steps.slice(index + 1),
    );
    return outer === undefined ? [step] : [outer, step];
  });
};

const guardsFor = (
  context: GuardContext,
  check: Suggestion,
  pairings: PairingMemo,
): Suggestion[] => {
  if (check.kind !== "value_equals" && check.kind !== "text_equals") return [];
  for (const step of guardSteps(context, check.pointer)) {
    const { siblings, all } = siblingsOf(context, step, pairings);
    const numbered = new Map<string, ReadonlySet<string>>();
    const numberedOf = (name: string) => {
      let set = numbered.get(name);
      if (set === undefined) {
        set = numberedAttributes(all, name);
        numbered.set(name, set);
      }
      return set;
    };
    const place = { step, numbered: numberedOf, varies: variesAmong(all) };
    const guards: Suggestion[] = [];
    // generation-cap: siblings read while looking for a guard
    for (const sibling of siblings.slice(0, MAX_SIBLINGS_READ)) {
      if (guards.length === MAX_GUARDS_PER_CHECK) break;
      const guard = siblingGuard(context, check, place, sibling);
      if (guard !== undefined) guards.push(guard);
    }
    if (guards.length > 0) return guards;
  }
  return [];
};

export const draftGuards = (
  context: GuardContext,
  suggested: readonly Suggestion[],
): Suggestion[] => {
  const taken = new Set(
    suggested.flatMap((check) => ("pointer" in check ? [check.pointer] : [])),
  );
  const placed = (guard: Suggestion) =>
    "value" in guard && isCoordinates(guard.value) ? 1 : 0;
  const pairings: PairingMemo = new Map();
  const guards: Suggestion[] = [];
  for (const check of suggested) {
    if (guards.filter((guard) => placed(guard) === 0).length >= MAX_GUARDS)
      break;
    for (const guard of guardsFor(context, check, pairings))
      if ("pointer" in guard && !taken.has(guard.pointer)) {
        taken.add(guard.pointer);
        guards.push(guard);
      }
  }
  return (
    guards
      .toSorted((left, right) => placed(left) - placed(right))
      // generation-cap: suggested guards
      .slice(0, MAX_GUARDS)
  );
};
