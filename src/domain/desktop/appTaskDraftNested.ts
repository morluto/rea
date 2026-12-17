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

const recordKey = (
  record: Element,
  records: readonly Element[],
  cousins: readonly Element[],
  chars: number,
) => {
  const values = Object.entries(record.attributes).flatMap(([key, value]) =>
    selectable(key, value) && typeof value === "string" && value.length <= chars
      ? [{ key, value }]
      : [],
  );
  const repeated = (key: string, value: string) =>
    cousins.some((cousin) => cousin.attributes[key] === value);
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
  ].filter(
    ({ key, value }) =>
      records.filter((other) => other.attributes[key] === value).length === 1,
  );
  return best === undefined
    ? undefined
    : {
        key: best.key,
        segment: escapeJsonPointerToken(
          `[name=${record.name}]${spellCondition({ prefix: "@", ...best })}`,
        ),
      };
};

const checkedKeys = (
  record: Element,
  likes: readonly Element[],
  skip: string,
) => {
  const keys: string[] = [];
  for (const [key, value] of Object.entries(record.attributes)) {
    const all = likes.map((like) => like.attributes[key]);
    if (
      key === skip ||
      typeof value !== "string" ||
      isIdentifyingAttribute(key) ||
      isPlaceholder(value) ||
      isStamp(value) ||
      isVolatileValue(value, isBookkeepingName(key)) ||
      isViewStateName(key) ||
      new Set(all).size < 2 ||
      keys.some((earlier) =>
        likes.every(
          (like) => like.attributes[earlier] === like.attributes[key],
        ),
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
        return records.flatMap((record) => {
          const key = recordKey(record, records, cousins, context.chars);
          if (key === undefined) return [];
          const at = [pointer, ...steps, "children", key.segment].join("/");
          const selected: { field: string; value: string }[] = [];
          for (const name of checkedKeys(
            record,
            [...records, ...cousins],
            key.key,
          )) {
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
