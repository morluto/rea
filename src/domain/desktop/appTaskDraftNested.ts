import { escapeJsonPointerToken } from "../jsonPointer.js";
import type { JsonValue } from "../jsonValue.js";
import type { DesktopTaskCheckInput } from "./appTask.js";
import {
  isBookkeepingName,
  isStamp,
  isVolatileValue,
} from "./appTaskDraftNoise.js";
import { valueEqualsCheck } from "./appTaskDraftScalars.js";
import {
  isGeneratedId,
  isIdentifyingAttribute,
  isPlaceholder,
  isViewStateName,
  rankAttributes,
} from "./attributeRank.js";
import { isXmlElement, resolvePointer } from "./viewPointer.js";
import { spellCondition } from "./viewSelector.js";
import {
  checkFits,
  likeMembers,
  type AddedContext,
} from "./appTaskDraftAdded.js";

type Element = Record<string, JsonValue> & {
  name: string;
  attributes: Record<string, JsonValue>;
  children: JsonValue[];
};

const MAX_NESTED_CHECKS = 6;
const MAX_PER_RECORD = 3;

const recordsIn = (element: JsonValue | undefined): Element[] => {
  if (!isXmlElement(element)) return [];
  const records: Element[] = [];
  for (const child of element.children) {
    if (!isXmlElement(child)) continue;
    if (
      (records[0] !== undefined && child.name !== records[0].name) ||
      Object.keys(child.attributes).length === 0 ||
      child.children.some(
        (value) => typeof value !== "string" || value.trim() !== "",
      )
    )
      return [];
    records.push(child);
  }
  return records;
};

interface RecordList {
  readonly steps: readonly string[];
  readonly records: readonly Element[];
}

export const recordListsOf = (element: JsonValue): RecordList[] => {
  const own = recordsIn(element);
  if (own.length > 0) return [{ steps: [], records: own }];
  const children = isXmlElement(element)
    ? element.children.filter(isXmlElement)
    : [];
  const tags = new Map<string, number>();
  for (const { name } of children) tags.set(name, (tags.get(name) ?? 0) + 1);
  return children.flatMap((child) => {
    if (tags.get(child.name) !== 1 || /[=[\]]/u.test(child.name)) return [];
    const records = recordsIn(child);
    return records.length > 0
      ? [
          {
            steps: ["children", escapeJsonPointerToken(`[name=${child.name}]`)],
            records,
          },
        ]
      : [];
  });
};

const cousinsOf = (
  likes: readonly JsonValue[],
  steps: readonly string[],
  tag: string,
): Element[] =>
  likes.flatMap((like) =>
    recordsIn(
      steps.length === 0
        ? like
        : resolvePointer(like, `/${steps.join("/")}`, "xml"),
    ).filter((record) => record.name === tag),
  );

const selectable = (key: string, value: JsonValue | undefined) =>
  typeof value === "string" &&
  value !== "" &&
  !/[=[\]]/u.test(key) &&
  !value.includes("][") &&
  !isStamp(value) &&
  !isPlaceholder(value) &&
  !isVolatileValue(value, isBookkeepingName(key));

type ColumnValue = JsonValue | undefined;

interface ColumnIndex {
  readonly distinct: ReadonlyMap<string, ReadonlySet<ColumnValue>>;
  readonly columns: ReadonlyMap<string, readonly ColumnValue[]>;
}

const indexedColumns = (items: readonly Element[]): ColumnIndex => {
  const keys = new Set<string>();
  for (const item of items)
    for (const key of Object.keys(item.attributes)) keys.add(key);
  const columns = new Map<string, ColumnValue[]>();
  const distinct = new Map<string, Set<ColumnValue>>();
  for (const key of keys) {
    const column = items.map((item) => item.attributes[key]);
    columns.set(key, column);
    distinct.set(key, new Set(column));
  }
  return { distinct, columns };
};

const sameColumn = (
  left: readonly ColumnValue[],
  right: readonly ColumnValue[],
): boolean => {
  for (let index = 0; index < left.length; index += 1)
    if (left[index] !== right[index]) return false;
  return true;
};

const countStringValues = (
  items: readonly Element[],
): ReadonlyMap<string, ReadonlyMap<string, number>> => {
  const counts = new Map<string, Map<string, number>>();
  for (const item of items)
    for (const [key, value] of Object.entries(item.attributes))
      if (typeof value === "string") {
        let byValue = counts.get(key);
        if (byValue === undefined) {
          byValue = new Map();
          counts.set(key, byValue);
        }
        byValue.set(value, (byValue.get(value) ?? 0) + 1);
      }
  return counts;
};

const recordKey = (
  record: Element,
  recordCounts: ReadonlyMap<string, ReadonlyMap<string, number>>,
  cousinValues: ReadonlyMap<string, ReadonlySet<ColumnValue>>,
  chars: number,
) => {
  const values = Object.entries(record.attributes).flatMap(([key, value]) =>
    selectable(key, value) && typeof value === "string" && value.length <= chars
      ? [{ key, value }]
      : [],
  );
  const repeated = (key: string, value: string) =>
    cousinValues.get(key)?.has(value) === true;
  const alone = (key: string, value: string) =>
    recordCounts.get(key)?.get(value) === 1;
  const [best] = [
    ...values.filter(
      ({ key, value }) =>
        isIdentifyingAttribute(key) &&
        !isGeneratedId(value) &&
        !repeated(key, value),
    ),
    ...rankAttributes(
      values.filter(({ key }) => !isIdentifyingAttribute(key)),
    ).filter(({ tier }) => tier < 3),
  ].filter(({ key, value }) => alone(key, value));
  return best === undefined
    ? undefined
    : {
        key: best.key,
        segment: escapeJsonPointerToken(
          `[name=${record.name}]${spellCondition({ prefix: "@", ...best })}`,
        ),
      };
};

const checkedKeys = (record: Element, skip: string, index: ColumnIndex) => {
  const keys: string[] = [];
  for (const [key, value] of Object.entries(record.attributes)) {
    if (
      key === skip ||
      typeof value !== "string" ||
      isIdentifyingAttribute(key) ||
      isPlaceholder(value) ||
      isStamp(value) ||
      isVolatileValue(value, isBookkeepingName(key)) ||
      isViewStateName(key) ||
      (index.distinct.get(key)?.size ?? 0) < 2 ||
      keys.some((earlier) =>
        sameColumn(index.columns.get(earlier)!, index.columns.get(key)!),
      )
    )
      continue;
    keys.push(key);
  }
  return keys;
};

export interface NestedContext extends Pick<AddedContext, "chars" | "long"> {
  readonly file: string;
  readonly final: JsonValue | null;
  readonly named: (pointer: string) => boolean;
}

export const nestedRecordChecks = (
  context: NestedContext,
  pointer: string,
  element: JsonValue,
): DesktopTaskCheckInput[] => {
  if (!isXmlElement(element)) return [];
  const likes = likeMembers(context.final, pointer, element.name, element);
  if (likes.length === 0) return [];
  return (
    recordListsOf(element)
      .flatMap(({ steps, records }) => {
        const cousins = cousinsOf(likes, steps, records[0]?.name ?? "");
        const recordCounts = countStringValues(records);
        const cousinValues = indexedColumns(cousins).distinct;
        const index = indexedColumns([...records, ...cousins]);
        return records.flatMap((record) => {
          const key = recordKey(
            record,
            recordCounts,
            cousinValues,
            context.chars,
          );
          if (key === undefined) return [];
          const at = [pointer, ...steps, "children", key.segment].join("/");
          const selected: { field: string; value: string }[] = [];
          for (const name of checkedKeys(record, key.key, index)) {
            const value = record.attributes[name];
            if (typeof value !== "string") continue;
            const field = `${at}/attributes/${escapeJsonPointerToken(name)}`;
            // generation-cap: suggested checks per nested record
            if (
              checkFits(context, field, value) &&
              selected.length < MAX_PER_RECORD
            )
              selected.push({ field, value });
          }
          return selected.flatMap(({ field, value }) =>
            context.named(field)
              ? [valueEqualsCheck(context.file, field, value)]
              : [],
          );
        });
      })
      // generation-cap: suggested nested checks
      .slice(0, MAX_NESTED_CHECKS)
  );
};
