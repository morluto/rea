import { escapeJsonPointerToken } from "../jsonPointer.js";
import type { JsonValue } from "../jsonValue.js";
import { collapseWhitespace, type DesktopTaskCheckInput } from "./appTask.js";
import {
  isBookkeeping,
  isBookkeepingName,
  inSplitDate,
  isStamp,
  isVolatileValue,
} from "./appTaskDraftNoise.js";
import { valueEqualsCheck } from "./appTaskDraftScalars.js";
import {
  isFieldRecordList,
  isRecordAt,
  wholeTextCheck,
} from "./appTaskDraftText.js";
import {
  isIdentifyingAttribute,
  isPlaceholder,
  isViewStateName,
  rankAttributes,
} from "./attributeRank.js";
import { pairMembers } from "./memberPairing.js";
import {
  elementText,
  isXmlElement,
  lastSelectorOf,
  resolvePointer,
  xmlParentPointer,
} from "./viewPointer.js";
import { isRecord } from "../../kernel/isRecord.js";

type Suggestion = DesktopTaskCheckInput;

const MAX_ATTRIBUTE_CHECKS = 6;
const MAX_FIELD_CHECKS = 5;
const ID_FIELD = /^(?:[^:]*:)?x?id$/iu;
const MIN_COPIED = 2;
const MIN_FIELD_CHARS = 3;

export interface AddedContext {
  readonly file: string;
  readonly ends: {
    readonly baseline: JsonValue | null;
    readonly final: JsonValue | null;
  };
  readonly named: (view: JsonValue | null, pointer: string) => boolean;
  readonly chars: number;
  readonly referenceRoots: () => readonly JsonValue[];
  readonly noisy?: (pointer: string) => boolean;
  readonly long?: string[];
}

export const checkFits = (
  context: Pick<AddedContext, "chars" | "long">,
  pointer: string,
  value: string,
): boolean => {
  if (value.length <= context.chars) return true;
  context.long?.push(pointer);
  return false;
};

type Element = Extract<JsonValue, Record<string, JsonValue>> & {
  readonly name: string;
  readonly children: JsonValue[];
};

type XmlMember = Element & {
  readonly attributes: Record<string, JsonValue>;
};

const memberList = (view: JsonValue | null, pointer: string): JsonValue[] => {
  const list = resolvePointer(view, pointer.replace(/\/[^/]+$/u, ""), "xml");
  return Array.isArray(list) ? list : [];
};

const sameTag = (item: JsonValue, tag: string): item is XmlMember =>
  isXmlElement(item) && item.name === tag;

interface SiblingLists {
  readonly all: XmlMember[];
  without?: {
    readonly member: Element;
    readonly siblings: XmlMember[];
  };
}

let activeSiblings: WeakMap<object, Map<string, SiblingLists>> | undefined;

export const withSiblingCache = <T>(callback: () => T): T => {
  const previous = activeSiblings;
  activeSiblings = new WeakMap();
  try {
    return callback();
  } finally {
    activeSiblings = previous;
  }
};

export const likeMembers = (
  view: JsonValue | null,
  pointer: string,
  tag: string,
  omit?: Element,
): XmlMember[] => {
  const items = memberList(view, pointer);
  if (activeSiblings === undefined)
    return items.filter(
      (item): item is XmlMember => item !== omit && sameTag(item, tag),
    );
  let byTag = activeSiblings.get(items);
  if (byTag === undefined) {
    byTag = new Map();
    activeSiblings.set(items, byTag);
  }
  let lists = byTag.get(tag);
  if (lists === undefined) {
    lists = {
      all: items.filter((item): item is XmlMember => sameTag(item, tag)),
    };
    byTag.set(tag, lists);
  }
  if (omit === undefined) return lists.all;
  if (lists.without?.member !== omit) {
    lists.without = {
      member: omit,
      siblings: lists.all.filter((item) => item !== omit),
    };
  }
  return lists.without.siblings;
};

const copiesSibling = (
  { ends }: AddedContext,
  pointer: string,
  element: Element,
  attributes: readonly { readonly key: string; readonly value: string }[],
) =>
  attributes.length >= MIN_COPIED &&
  [ends.baseline, ends.final].some((view) =>
    likeMembers(view, pointer, element.name, element).some((item) =>
      attributes.every(({ key, value }) => item.attributes[key] === value),
    ),
  );

const idsIn = (roots: readonly JsonValue[]): ReadonlySet<string> => {
  const ids = new Set<string>();
  const pending: JsonValue[] = [];
  for (const root of roots) pending.push(root);
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (isXmlElement(node)) {
      if (isViewStateName(node.name)) continue;
      for (const [key, value] of Object.entries(node.attributes))
        if (typeof value === "string" && /^(?:[^:]*:)?(?:id|key)$/iu.test(key))
          ids.add(value);
      for (const child of node.children) pending.push(child);
    } else if (isRecord(node)) {
      for (const child of Object.values(node)) pending.push(child);
    } else if (Array.isArray(node)) {
      for (const child of node) pending.push(child);
    }
  }
  return ids;
};

const selectorKeys = (pointer: string): ReadonlySet<string> =>
  new Set(
    lastSelectorOf(pointer)
      .filter(({ prefix }) => prefix === "@")
      .map(({ key }) => key),
  );

export const attributeChecks = (
  context: AddedContext,
  pointer: string,
  element: Element,
): Suggestion[] => {
  const { ends, file } = context;
  if (
    likeMembers(ends.final, pointer, element.name).length < 2 &&
    likeMembers(ends.baseline, pointer, element.name).length === 0
  )
    return [];
  const selected = selectorKeys(pointer);
  const own = Object.entries(
    isRecord(element.attributes) ? element.attributes : {},
  ).flatMap(([key, value]) =>
    typeof value === "string" &&
    !selected.has(key) &&
    !isIdentifyingAttribute(key)
      ? [{ key, value }]
      : [],
  );
  let fields = own;
  if (copiesSibling(context, pointer, element, own)) {
    const ids = idsIn(context.referenceRoots());
    fields = own.filter(
      ({ value }) => ids.has(value) && !/^-?\d+$/u.test(value),
    );
    if (fields.length === 0) return [];
  }
  const nested = element.children.some(isXmlElement);
  const likes = likeMembers(ends.final, pointer, element.name, element);
  const shared = new Map<string, boolean>();
  const everywhere = (key: string, value: string) => {
    const id = JSON.stringify([key, value]);
    let known = shared.get(id);
    if (known === undefined) {
      known = likes.every((item) => item.attributes[key] === value);
      shared.set(id, known);
    }
    return known;
  };
  const usual = (key: string, value: string) =>
    likes.length > 1 && everywhere(key, value) ? 1 : 0;
  const eligible = fields.filter(
    ({ key, value }) =>
      !(nested && everywhere(key, value)) &&
      !isPlaceholder(value) &&
      !isStamp(value) &&
      !isVolatileValue(
        value,
        isBookkeeping(element) || isBookkeepingName(key),
      ) &&
      !isViewStateName(key),
  );
  const at = (key: string) =>
    `${pointer}/attributes/${escapeJsonPointerToken(key)}`;
  return (
    rankAttributes(
      eligible.filter(({ key, value }) => checkFits(context, at(key), value)),
    )
      .toSorted(
        (left, right) =>
          usual(left.key, left.value) - usual(right.key, right.value),
      )
      // generation-cap: suggested attribute checks
      .slice(0, MAX_ATTRIBUTE_CHECKS)
      .map(({ key, value }) => valueEqualsCheck(file, at(key), value))
  );
};

const keptFieldPieces = (node: JsonValue, bookkeeping = false): string[] => {
  const pieces: string[] = [];
  let run = "";
  const flush = () => {
    if (run !== "") pieces.push(run);
    run = "";
  };
  const visit = (value: JsonValue, inBookkeeping: boolean): void => {
    if (typeof value === "string") {
      if (isStamp(value) || isVolatileValue(value.trim(), inBookkeeping))
        flush();
      else run += value;
      return;
    }
    if (!isXmlElement(value)) return;
    if (isStamp(elementText(value))) {
      flush();
      return;
    }
    const nestedBookkeeping = inBookkeeping || isBookkeeping(value);
    for (const child of value.children) visit(child, nestedBookkeeping);
  };
  visit(node, bookkeeping);
  flush();
  return pieces;
};

const keptNamedAncestor = (context: AddedContext, pointer: string) => {
  const { ends } = context;
  for (
    let at = xmlParentPointer(pointer);
    at !== undefined;
    at = xmlParentPointer(at)
  ) {
    if (!context.named(ends.final, at)) continue;
    const before = resolvePointer(ends.baseline, at, "xml");
    if (!isXmlElement(before)) continue;
    const holder = resolvePointer(ends.final, at, "xml");
    if (isXmlElement(holder)) return { at, before, holder };
  }
  return undefined;
};

export const fieldChecks = (
  context: AddedContext,
  pointer: string,
  element: Element,
): Suggestion[] => {
  const { ends, file } = context;
  if (
    !isRecordAt(ends.final, pointer, element) ||
    likeMembers(ends.final, pointer, element.name).length < 2
  )
    return [];
  const ancestor = keptNamedAncestor(context, pointer);
  if (ancestor === undefined) return [];
  const { at, before, holder } = ancestor;
  const onRecord = context.named(ends.final, pointer);
  const seen = onRecord ? "" : elementText(before);
  const { keys } = pairMembers(element.children, [], undefined, "xml").newer;
  const texts: string[] = [];
  let alreadySeen = false;
  element.children.forEach((field, index) => {
    if (!isXmlElement(field)) return;
    const key = keys[index] ?? String(index);
    const fieldAt = `${pointer}/children/${key.startsWith("[") ? escapeJsonPointerToken(key) : key}`;
    if (
      ID_FIELD.test(field.name) ||
      inSplitDate(ends.final, fieldAt) ||
      context.noisy?.(fieldAt) === true
    )
      return;
    for (const value of keptFieldPieces(field)) {
      const text = value.trim();
      if (
        text.length < MIN_FIELD_CHARS ||
        !/[\p{L}\d]/u.test(text) ||
        isStamp(text) ||
        isVolatileValue(text, isBookkeeping(field))
      )
        continue;
      if (seen.includes(text)) {
        alreadySeen = true;
        continue;
      }
      if (!checkFits(context, fieldAt, value)) continue;
      texts.push(text);
    }
  });
  if (texts.length > 0)
    // generation-cap: suggested field checks
    return [...new Set(texts)].slice(0, MAX_FIELD_CHECKS).map((value) => ({
      kind: "text_contains" as const,
      file,
      pointer: onRecord ? pointer : at,
      value,
    }));
  if (onRecord) return [];
  const now = elementText(holder);
  const plain = keptFieldPieces(holder).join("");
  const seedPlain = keptFieldPieces(before).join("");
  if (
    !alreadySeen ||
    plain === seedPlain ||
    plain.length === 0 ||
    plain.length > context.chars
  )
    return [];
  if (plain === now)
    return [{ kind: "text_equals", file, pointer: at, value: now }];
  const addedPlain = keptFieldPieces(element).join("");
  const seed = elementText(before);
  return addedPlain.length >= MIN_FIELD_CHARS &&
    now.includes(addedPlain) &&
    !seed.includes(addedPlain)
    ? [{ kind: "text_contains", file, pointer: at, value: addedPlain }]
    : [];
};

const sharedFields = (
  { ends }: AddedContext,
  pointer: string,
  element: Element,
) => {
  const likes = likeMembers(ends.final, pointer, element.name, element);
  const fields = likes.map(
    (item) =>
      new Set(
        item.children.flatMap((field) =>
          isXmlElement(field)
            ? [`${field.name}\u0000${elementText(field)}`]
            : [],
        ),
      ),
  );
  const [first, ...rest] = fields;
  return new Set(
    [...(first ?? [])].filter((field) => rest.every((own) => own.has(field))),
  );
};

export const recordChecks = (
  context: AddedContext,
  pointer: string,
  element: Element,
): Suggestion[] => {
  const { ends } = context;
  if (
    !isRecordAt(ends.final, pointer, element) ||
    (likeMembers(ends.final, pointer, element.name).length < 2 &&
      likeMembers(ends.baseline, pointer, element.name).length === 0)
  )
    return [];
  const fields = fieldsOf(context, pointer, element, { nested: true });
  return (
    (
      fields.length > 0
        ? fields
        : fieldsOf(context, pointer, element, { nested: true, selector: true })
    )
      // generation-cap: suggested field checks
      .slice(0, MAX_FIELD_CHECKS)
  );
};

const holdsIds = (element: Element): boolean =>
  element.children.some(
    (child) =>
      isXmlElement(child) && (ID_FIELD.test(child.name) || holdsIds(child)),
  );

const fieldsOf = (
  context: AddedContext,
  pointer: string,
  element: Element,
  { nested, selector = false }: { nested: boolean; selector?: boolean },
): Suggestion[] => {
  const { ends, file } = context;
  const { keys } = pairMembers(element.children, [], undefined, "xml").newer;
  const skipped = sharedFields(context, pointer, element);
  if (!selector)
    for (const { prefix, key, value } of lastSelectorOf(pointer))
      if (prefix === ">") skipped.add(`${key}\u0000${value}`);
  return element.children.flatMap((field, index): Suggestion[] => {
    const key = keys[index] ?? "";
    const at = `${pointer}/children/${escapeJsonPointerToken(key)}`;
    if (
      !isXmlElement(field) ||
      !key.startsWith("[") ||
      ID_FIELD.test(field.name) ||
      context.noisy?.(at) === true ||
      [elementText(field), collapseWhitespace(elementText(field))].some(
        (text) => skipped.has(`${field.name}\u0000${text}`),
      ) ||
      inSplitDate(ends.final, at) ||
      !context.named(ends.final, at)
    )
      return [];
    if (nested && isFieldRecordList(field.children)) {
      const records = pairMembers(field.children, [], undefined, "xml").newer
        .keys;
      return field.children.flatMap((record, place) =>
        isXmlElement(record)
          ? fieldsOf(
              context,
              `${at}/children/${escapeJsonPointerToken(records[place] ?? "")}`,
              record,
              { nested: false },
            )
          : [],
      );
    }
    const pieces = keptFieldPieces(field).filter((piece) => {
      const text = piece.trim();
      return (
        text !== "" &&
        !isStamp(text) &&
        !isVolatileValue(text, isBookkeeping(field))
      );
    });
    if (pieces.length === 0 || holdsIds(field)) return [];
    const whole = elementText(field);
    if (pieces.length === 1 && pieces[0]?.trim() === whole.trim())
      return checkFits(context, at, whole)
        ? [wholeTextCheck(file, at, whole, undefined)]
        : [];
    return pieces.flatMap((value) =>
      checkFits(context, at, value)
        ? [{ kind: "text_contains" as const, file, pointer: at, value }]
        : [],
    ) satisfies Suggestion[];
  });
};
