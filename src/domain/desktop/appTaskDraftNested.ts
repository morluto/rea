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

interface ValueCount {
  local: number;
  total: number;
}

interface Column {
  readonly counts: Map<string, ValueCount>;
  group: number;
}

interface ColumnIndex {
  readonly columns: ReadonlyMap<string, Column>;
  readonly rows: number;
}

const indexedColumns = (
  records: readonly Element[],
  cousins: readonly Element[],
): ColumnIndex => {
  const columns = new Map<string, Column>();
  let nextGroup = 1;
  const addRow = (row: Element, local: boolean) => {
    const groupsByPrefix = new Map<number, Map<JsonValue, number>>();
    for (const key of Object.keys(row.attributes)) {
      let column = columns.get(key);
      if (column === undefined) {
        if (!local) continue;
        column = { counts: new Map(), group: 0 };
        columns.set(key, column);
      }
      const value = row.attributes[key];
      if (value === undefined) continue;
      let groups = groupsByPrefix.get(column.group);
      if (groups === undefined) {
        groups = new Map();
        groupsByPrefix.set(column.group, groups);
      }
      let group = groups.get(value);
      if (group === undefined) {
        group = nextGroup++;
        groups.set(value, group);
      }
      column.group = group;
      if (typeof value !== "string") continue;
      let count = column.counts.get(value);
      if (count === undefined) {
        if (!local) continue;
        count = { local: 0, total: 0 };
        column.counts.set(value, count);
      }
      if (local) count.local++;
      count.total++;
    }
  };
  for (const record of records) addRow(record, true);
  for (const cousin of cousins) addRow(cousin, false);
  return { columns, rows: records.length + cousins.length };
};

const recordKey = (record: Element, index: ColumnIndex, chars: number) => {
  const values = Object.entries(record.attributes).flatMap(([key, value]) => {
    if (
      typeof value !== "string" ||
      !selectable(key, value) ||
      value.length > chars
    )
      return [];
    const count = index.columns.get(key)?.counts.get(value);
    if (count?.local !== 1) return [];
    if (isIdentifyingAttribute(key) && count.total !== 1) return [];
    return [{ key, value }];
  });
  const [best] = [
    ...values.filter(
      ({ key, value }) => isIdentifyingAttribute(key) && !isGeneratedId(value),
    ),
    ...rankAttributes(
      values.filter(({ key }) => !isIdentifyingAttribute(key)),
    ).filter(({ tier }) => tier < 3),
  ];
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
  const seen = new Set<number>();
  for (const [key, value] of Object.entries(record.attributes)) {
    const column = index.columns.get(key);
    if (
      key === skip ||
      typeof value !== "string" ||
      isIdentifyingAttribute(key) ||
      isPlaceholder(value) ||
      isStamp(value) ||
      isVolatileValue(value, isBookkeepingName(key)) ||
      isViewStateName(key) ||
      column === undefined ||
      column.counts.get(value)?.total === index.rows ||
      seen.has(column.group)
    )
      continue;
    seen.add(column.group);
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
        const index = indexedColumns(records, cousins);
        return records.flatMap((record) => {
          const key = recordKey(record, index, context.chars);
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
