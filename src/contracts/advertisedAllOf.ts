import { isDeepStrictEqual } from "node:util";

import { isRecord } from "../kernel/isRecord.js";

type Schema = Record<string, unknown>;

export const isStringList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const NEGATED_CLASS_PATTERN = /^\^\[\^((?:\\.|[^\]\\])+)\]([*+])\$$/u;

const hasEdgeHyphen = (body: string): boolean =>
  body.startsWith("-") || body.endsWith("-");

const conjoinedPattern = (left: string, right: string): string | undefined => {
  const first = NEGATED_CLASS_PATTERN.exec(left);
  const second = NEGATED_CLASS_PATTERN.exec(right);
  if (
    first?.[1] === undefined ||
    second?.[1] === undefined ||
    hasEdgeHyphen(first[1]) ||
    hasEdgeHyphen(second[1])
  )
    return undefined;
  const repeat = first[2] === "+" || second[2] === "+" ? "+" : "*";
  return `^[^${first[1]}${second[1]}]${repeat}$`;
};

const TIGHTER_BOUND: Readonly<
  Record<string, (a: number, b: number) => number>
> = {
  minimum: Math.max,
  exclusiveMinimum: Math.max,
  minLength: Math.max,
  minItems: Math.max,
  maximum: Math.min,
  exclusiveMaximum: Math.min,
  maxLength: Math.min,
  maxItems: Math.min,
};

export const mergeAllOf = (
  schema: Schema,
  dropped: (pattern: string) => void,
): Schema => {
  if (!Array.isArray(schema.allOf)) return schema;
  const { allOf, ...merged } = schema;
  const tails = new Map<string, Schema>();
  for (const key of TUPLE_TAIL_KEYS)
    if (isTupleTail(merged, key)) tails.set(key, merged);
  for (const member of allOf) {
    if (!isRecord(member)) continue;
    const flattened = mergeAllOf(member, dropped);
    for (const [key, value] of Object.entries(flattened)) {
      if (key === "additionalProperties") continue;
      if (!Object.hasOwn(merged, key)) {
        merged[key] = value;
        if (isTupleTail(flattened, key)) tails.set(key, flattened);
      } else conjoinKeyword(merged, key, value, dropped);
    }
  }
  for (const [key, owner] of tails)
    if (tuplePositions(owner)?.length !== tuplePositions(merged)?.length)
      delete merged[key];
  return merged;
};

const conjoinKeyword = (
  merged: Schema,
  key: string,
  value: unknown,
  dropped: (pattern: string) => void,
): void => {
  const current = merged[key];
  if (isDeepStrictEqual(current, value)) return;
  const tighter = TIGHTER_BOUND[key];
  if (key === "required" && isStringList(current) && isStringList(value))
    merged.required = [...new Set([...current, ...value])];
  else if (
    tighter !== undefined &&
    typeof current === "number" &&
    typeof value === "number"
  )
    merged[key] = tighter(current, value);
  else if (
    key === "pattern" &&
    typeof current === "string" &&
    typeof value === "string"
  ) {
    const conjoined = conjoinedPattern(current, value);
    if (conjoined === undefined) dropped(value);
    else merged.pattern = conjoined;
  }
};

const TUPLE_TAIL_KEYS = ["items", "additionalItems"] as const;

const tuplePositions = (schema: Schema): readonly unknown[] | undefined =>
  Array.isArray(schema.prefixItems)
    ? schema.prefixItems
    : Array.isArray(schema.items)
      ? schema.items
      : undefined;

const isTupleTail = (schema: Schema, key: string): boolean =>
  (key === "additionalItems" && Array.isArray(schema.items)) ||
  (key === "items" &&
    Array.isArray(schema.prefixItems) &&
    !Array.isArray(schema.items));
