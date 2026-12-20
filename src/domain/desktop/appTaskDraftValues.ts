import { escapeJsonPointerToken } from "../jsonPointer.js";
import { z } from "zod";

import { jsonValueSchema, type JsonValue } from "../jsonValue.js";
import {
  attributeKeyOf,
  NOISE_REASONS,
  type NoiseReason,
} from "./appTaskDraftNoise.js";
import { isIdentifyingAttribute, isViewStateName } from "./attributeRank.js";
import type { DesktopStateDifference } from "./stateChanges.js";
import { alternativePointers } from "./appTaskDraftAlternatives.js";
import { isIdReference } from "./appTaskDraftMirrors.js";
import { recordListsOf } from "./appTaskDraftNested.js";
import { isFieldRecordList, isRecordAt } from "./appTaskDraftText.js";
import { attributesOf, compactValue, previewWriter } from "./compactValue.js";
import {
  pairMembers,
  pairedAtSeed,
  withSeedPairingCache,
} from "./memberPairing.js";
import { isXmlElement, locatePointer, resolvePointer } from "./viewPointer.js";
import { isRecord } from "../../kernel/isRecord.js";

export const VALUE_NOTES = ["by_position", ...NOISE_REASONS] as const;
export type ValueNote = (typeof VALUE_NOTES)[number];

export interface ValueReference {
  readonly attribute?: string;
  readonly value: string;
  readonly element: string;
}

export interface DraftValue {
  readonly pointer: string;
  readonly kind: "added" | "changed" | "removed";
  readonly before: JsonValue;
  readonly after: JsonValue;
  readonly note?: ValueNote;
  readonly refers_to?: readonly ValueReference[];
  readonly alternatives?: readonly string[];
}

export const draftValueSchema = z.strictObject({
  pointer: z
    .string()
    .describe(
      "Where the value is, as a check names it: by selector, by position only where the note says by_position.",
    ),
  kind: z
    .enum(["added", "changed", "removed"])
    .describe(
      "before is the value at the seed and after at the end: a scalar, or an element as compact XML, cut at 600 characters; null at the end that lacks it.",
    ),
  before: jsonValueSchema,
  after: jsonValueSchema,
  note: z
    .enum(VALUE_NOTES)
    .exactOptional()
    .describe(
      "by_position: no selector names it, so no check can use the pointer; view_state, renumbered, volatile, timestamp, upkeep or layout: noise the app writes, left out of the suggested checks.",
    ),
  refers_to: z
    .array(
      z.strictObject({
        attribute: z.string().exactOptional(),
        value: z.string(),
        element: z.string(),
      }),
    )
    .exactOptional()
    .describe(
      'Other elements a value names by their key or id, such as category 44 naming <cat key="44" name="Groceries"/>.',
    ),
  alternatives: z
    .array(z.string())
    .exactOptional()
    .describe(
      "A changed value's pointer naming its element by another identifier or name it holds alone, such as a shape's draw:name, for a check to use instead; at most three.",
    ),
});

export const VALUE_LIMITS = {
  entries: 20,
  fileBytes: 8 * 1024,
  draftBytes: 24 * 1024,
  chars: 600,
  references: 5,
} as const;

const MAX_REFERENCE_CHARS = 64;

const referable = (value: string) =>
  value.trim() !== "" && value.length <= MAX_REFERENCE_CHARS;

const PER_TAG = 3;

const indexUnder = (
  index: Map<string, Map<string, JsonValue[]>>,
  value: string,
  node: JsonValue & { readonly name: string },
) => {
  const byTag = index.get(value) ?? new Map<string, JsonValue[]>();
  index.set(value, byTag);
  const tagged = byTag.get(node.name) ?? [];
  byTag.set(node.name, tagged);
  if (tagged.length < PER_TAG && !tagged.includes(node)) tagged.push(node);
};

const referenceIndex = (roots: readonly JsonValue[]) => {
  const index = new Map<string, Map<string, JsonValue[]>>();
  const pending: JsonValue[] = [...roots];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (isXmlElement(node) && isViewStateName(node.name)) continue;
    if (isXmlElement(node)) {
      for (const [key, value] of Object.entries(attributesOf(node)))
        if (
          typeof value === "string" &&
          referable(value) &&
          /^(?:key|id)$/iu.test(localOf(key))
        )
          indexUnder(index, value, node);
      for (const child of node.children) {
        const id = leafText(child);
        if (
          isXmlElement(child) &&
          /^id$/iu.test(localOf(child.name)) &&
          id !== undefined &&
          referable(id)
        )
          indexUnder(index, id, node);
      }
    }
    const children = isXmlElement(node)
      ? node.children
      : Array.isArray(node)
        ? node
        : isRecord(node)
          ? Object.values(node)
          : [];
    for (const child of children) pending.push(child);
  }
  return index;
};

const localOf = (name: string) => name.split(":").at(-1) ?? name;

const leafText = (node: JsonValue): string | undefined => {
  if (!isXmlElement(node) || node.children.length !== 1) return undefined;
  const [only] = node.children;
  return typeof only === "string" ? only : undefined;
};

const referenceTag = (
  element: Record<string, JsonValue> & { name: string },
) => {
  const writer = previewWriter(VALUE_LIMITS.chars);
  if (!writer.startTag(element)) return writer.result();
  const children = isXmlElement(element) ? element.children : [];
  if (children.length === 0) {
    writer.push("/>");
    return writer.result();
  }
  if (!writer.push(">")) return writer.result();
  const named = children.find(
    (child) =>
      isXmlElement(child) &&
      /^(?:name|title|label)$/iu.test(localOf(child.name)) &&
      leafText(child) !== undefined,
  );
  if (isXmlElement(named)) {
    if (
      !writer.push("<") ||
      !writer.push(named.name) ||
      !writer.push(">") ||
      !writer.escaped(leafText(named) ?? "") ||
      !writer.push("</") ||
      !writer.push(named.name) ||
      !writer.push(">")
    )
      return writer.result();
  }
  writer.push("…");
  return writer.result();
};

const stemOf = (attribute: string, tag: string) => {
  const left = localOf(attribute).toLowerCase();
  const right = localOf(tag).toLowerCase();
  return (
    Math.min(left.length, right.length) >= 3 &&
    (left.startsWith(right) || right.startsWith(left))
  );
};

const referencesFrom = (
  index: ReadonlyMap<string, ReadonlyMap<string, readonly JsonValue[]>>,
) => {
  const resolve = (
    value: string,
    attribute: string | undefined,
    self: JsonValue | undefined,
  ): ValueReference | undefined => {
    if (!referable(value)) return undefined;
    const plain = /^-?\d+(?:\.\d+)?$/u.test(value);
    const found = [...(index.get(value)?.values() ?? [])]
      .flat()
      .filter(
        (node) =>
          node !== self &&
          (!plain ||
            (attribute !== undefined &&
              isXmlElement(node) &&
              (stemOf(attribute, node.name) ||
                /(?:id|ref|key)$/iu.test(localOf(attribute))))),
      );
    const stemmed =
      found.length === 1 || attribute === undefined
        ? found
        : found.filter(
            (node) => isXmlElement(node) && stemOf(attribute, node.name),
          );
    const named = stemmed.filter(
      (node) =>
        isXmlElement(node) &&
        localOf(node.name).toLowerCase() ===
          localOf(attribute ?? "").toLowerCase(),
    );
    const hinted = stemmed.length > 1 && named.length === 1 ? named : stemmed;
    const [element] = hinted;
    return hinted.length === 1 && isXmlElement(element)
      ? {
          ...(attribute === undefined ? {} : { attribute }),
          value,
          element: referenceTag(element),
        }
      : undefined;
  };
  return resolve;
};

const uniqueReferences = (references: readonly ValueReference[]) => {
  const seen = new Set<string>();
  return references.filter(({ attribute, value }) => {
    const key = JSON.stringify([attribute, value]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export interface ValueContext {
  readonly ends: {
    readonly baseline: JsonValue | null;
    readonly final: JsonValue | null;
  };
  readonly listed: (view: JsonValue | null, pointer: string) => boolean;
  readonly noise: (pointer: string) => NoiseReason | undefined;
  readonly format: (
    view: JsonValue | null,
    pointer: string,
  ) => "json" | "xml" | "archive";
  readonly referenceRoots: (view: JsonValue | null) => readonly JsonValue[];
}

const byteLength = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;

const MAX_NESTED_RECORDS = 10;

const attributeReferences = (
  resolve: ReturnType<typeof referencesFrom>,
  element: JsonValue,
) =>
  Object.entries(isXmlElement(element) ? element.attributes : {}).flatMap(
    ([key, item]) =>
      typeof item === "string" &&
      ((!isIdentifyingAttribute(key) && !/^key$/iu.test(key)) ||
        isIdReference(element))
        ? (resolve(item, key, element) ?? [])
        : [],
  );

const referencesOf = (
  resolve: ReturnType<typeof referencesFrom>,
  view: JsonValue | null,
  pointer: string,
  value: JsonValue | undefined,
): ValueReference[] => {
  if (isXmlElement(value))
    return uniqueReferences([
      ...attributeReferences(resolve, value),
      ...recordListsOf(value)
        .flatMap(({ records }) => records)
        // generation-cap: nested records read for references
        .slice(0, MAX_NESTED_RECORDS)
        .flatMap((record) => attributeReferences(resolve, record)),
      ...[value, ...value.children].flatMap((field) => {
        const text = leafText(field);
        return isXmlElement(field) &&
          text !== undefined &&
          !/^id$/iu.test(localOf(field.name))
          ? (resolve(text, field.name, value) ?? [])
          : [];
      }),
    ]);
  if (typeof value !== "string") return [];
  const segments = pointer.split("/");
  const attribute =
    segments.at(-2) === "attributes" ? attributeKeyOf(pointer) : undefined;
  const owner = resolvePointer(view, segments.slice(0, -2).join("/"), "xml");
  return [resolve(value, attribute, owner) ?? []].flat();
};

const seedValue = (
  { ends, format }: ValueContext,
  pointer: string,
  seen: JsonValue | undefined,
) => {
  if (seen !== undefined) return seen;
  const key = attributeKeyOf(pointer);
  if (key === undefined || format(ends.final, pointer) !== "xml")
    return undefined;
  const member = pairedAtSeed(ends, pointer.split("/").slice(0, -2).join("/"));
  return isXmlElement(member) ? member.attributes[key] : undefined;
};

const entryOf = (
  context: ValueContext,
  references: (view: JsonValue | null) => ReturnType<typeof referencesFrom>,
  pointer: string,
  kind: DraftValue["kind"],
): DraftValue => {
  const { baseline, final } = context.ends;
  const view = kind === "removed" ? baseline : final;
  const format = context.format(view, pointer);
  const located = locatePointer(view, pointer, format);
  const found = located.kind === "value";
  const value = found ? located.value : undefined;
  const listPointer = pointer.replace(/\/\d+$/u, "");
  const indexedText =
    found &&
    format === "xml" &&
    kind !== "changed" &&
    /\/children\/\d+$/u.test(pointer) &&
    Array.isArray(resolvePointer(view, listPointer, "xml")) &&
    isXmlElement(
      resolvePointer(view, listPointer.replace(/\/children$/u, ""), "xml"),
    );
  const note: ValueNote | undefined =
    found && located.byPosition.length > 0
      ? "by_position"
      : (context.noise(pointer) ?? (indexedText ? "by_position" : undefined));
  const refers =
    format === "xml"
      ? referencesOf(references(view), view, pointer, value).slice(
          0,
          VALUE_LIMITS.references,
        )
      : [];
  const alternatives =
    kind === "changed" && note === undefined && format === "xml"
      ? alternativePointers(view, pointer)
      : [];
  let before: JsonValue = null;
  if (kind !== "added") {
    const seedFormat =
      kind === "removed" ? format : context.format(baseline, pointer);
    const seed =
      kind === "removed"
        ? value
        : resolvePointer(baseline, pointer, seedFormat);
    before = compactValue(
      seedValue(context, pointer, seed),
      VALUE_LIMITS.chars,
      seedFormat,
    );
  }
  return {
    pointer,
    kind,
    before,
    after:
      kind === "removed"
        ? null
        : compactValue(value, VALUE_LIMITS.chars, format),
    ...(note === undefined ? {} : { note }),
    ...(refers.length === 0 ? {} : { refers_to: refers }),
    ...(alternatives.length === 0 ? {} : { alternatives }),
  };
};

const fieldsOf = (view: JsonValue | null, pointer: string): string[] => {
  const value = resolvePointer(view, pointer, "xml");
  const list = resolvePointer(view, pointer.replace(/\/[^/]+$/u, ""), "xml");
  if (
    !isXmlElement(value) ||
    !/\/children\/[^/]+$/u.test(pointer) ||
    !Array.isArray(list) ||
    list.filter((item) => isXmlElement(item) && item.name === value.name)
      .length < 2 ||
    !isRecordAt(view, pointer, value) ||
    !value.children.some((child) => leafText(child) !== undefined)
  )
    return [pointer];
  const members = (children: readonly JsonValue[]) => {
    const { keys } = pairMembers(children, [], undefined, "xml").newer;
    return children.flatMap((child, index) =>
      isXmlElement(child)
        ? [{ child, key: escapeJsonPointerToken(keys[index] ?? String(index)) }]
        : [],
    );
  };
  return members(value.children).flatMap(({ child, key }) => {
    const at = `${pointer}/children/${key}`;
    return isFieldRecordList(child.children)
      ? members(child.children).map((record) => `${at}/children/${record.key}`)
      : [at];
  });
};

const rank = (entry: DraftValue) =>
  entry.note === undefined
    ? typeof entry.after === "string" &&
      !entry.after.startsWith("<") &&
      /\/children\/\d+$/u.test(entry.pointer)
      ? 0
      : 1
    : entry.note === "by_position"
      ? 2
      : 3;

type DraftChange = Pick<
  DesktopStateDifference,
  DraftValue["kind"] | `${DraftValue["kind"]}_count`
>;

const draftValuesWithin = (
  change: DraftChange,
  context: ValueContext,
): { readonly values: DraftValue[]; readonly cut: boolean } => {
  const indexes = new Map<
    JsonValue | null,
    ReturnType<typeof referencesFrom>
  >();
  const references = (view: JsonValue | null) => {
    const known = indexes.get(view);
    if (known !== undefined) return known;
    const made = referencesFrom(referenceIndex(context.referenceRoots(view)));
    indexes.set(view, made);
    return made;
  };
  const { baseline, final } = context.ends;
  const entries = [
    ...change.added
      .filter((pointer) => context.listed(final, pointer))
      .flatMap((pointer) =>
        context.format(final, pointer) === "xml"
          ? fieldsOf(final, pointer)
          : [pointer],
      )
      .map((pointer) => entryOf(context, references, pointer, "added")),
    ...change.changed
      .filter((pointer) => context.listed(final, pointer))
      .map((pointer) => entryOf(context, references, pointer, "changed")),
    ...change.removed
      .filter((pointer) => context.listed(baseline, pointer))
      .map((pointer) => entryOf(context, references, pointer, "removed")),
  ].toSorted((left, right) => rank(left) - rank(right));
  const values: DraftValue[] = [];
  let bytes = 2;
  for (const entry of entries) {
    const size = byteLength(entry) + (values.length === 0 ? 0 : 1);
    if (
      values.length >= VALUE_LIMITS.entries ||
      bytes + size > VALUE_LIMITS.fileBytes
    )
      break;
    values.push(entry);
    bytes += size;
  }
  const listedAll =
    change.added.length === change.added_count &&
    change.changed.length === change.changed_count &&
    change.removed.length === change.removed_count;
  return { values, cut: values.length < entries.length || !listedAll };
};

export const draftValues = (
  change: DraftChange,
  context: ValueContext,
): { readonly values: DraftValue[]; readonly cut: boolean } =>
  withSeedPairingCache(() => draftValuesWithin(change, context));

export const oneEnd = <Change extends DraftChange>(
  change: Change,
  created: boolean,
): Change => ({
  ...change,
  added: created ? change.added : [],
  added_count: created ? change.added_count : 0,
  removed: created ? [] : change.removed,
  removed_count: created ? 0 : change.removed_count,
  changed: [],
  changed_count: 0,
});

export const withinDraftBudget = <
  File extends { values: readonly DraftValue[]; values_cut: boolean },
>(
  files: readonly File[],
): File[] => {
  let left = VALUE_LIMITS.draftBytes - files.length * 2;
  return files.map((file) => {
    const kept: DraftValue[] = [];
    for (const entry of file.values) {
      const size = byteLength(entry) + (kept.length === 0 ? 0 : 1);
      if (size > left) break;
      kept.push(entry);
      left -= size;
    }
    return kept.length === file.values.length
      ? file
      : { ...file, values: kept, values_cut: true };
  });
};
