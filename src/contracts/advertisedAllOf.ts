import { isDeepStrictEqual } from "node:util";

import { isRecord } from "../kernel/isRecord.js";

// Hoisting `allOf` members for the portable advertised dialect, which has no
// `allOf`. Every merge is exact or widening; see `advertisedDialectProjection`.

type Schema = Record<string, unknown>;

export const isStringList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

// A full-match pattern over one negated class, such as `^[^\x00]*$`.
const NEGATED_CLASS_PATTERN = /^\^\[\^((?:\\.|[^\]\\])+)\]([*+])\$$/u;

/**
 * A literal `-` at either end of a class body could form a range once two
 * bodies are joined: `[^a-]` and `[^z]` would become `[^a-z]`. Declining
 * such a join, even of an escaped `\-`, only leaves the rule to guidance.
 */
const hasEdgeHyphen = (body: string): boolean =>
  body.startsWith("-") || body.endsWith("-");

/**
 * One pattern matching exactly the strings both match, or undefined. Two
 * negated classes conjoin into one class; the portable dialect has no
 * look-around to conjoin other patterns.
 */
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

/** Conjoined bounds keep the tighter value, which is exact. */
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

/**
 * Hoist `allOf` members into their parent. Required names unite, bounds keep
 * the tighter value and negated-class patterns conjoin, all exactly. Any other
 * keyword the parent already sets differently is dropped, which only widens
 * the advertisement; a dropped pattern is named in `dropped`.
 */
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
      if (!Object.hasOwn(merged, key)) {
        merged[key] = value;
        if (isTupleTail(flattened, key)) tails.set(key, flattened);
      } else conjoinKeyword(merged, key, value, dropped);
    }
  }
  // A closed object's properties and patterns are scoped to its own schema
  // object. Hoisting its closure beside another member's properties can
  // reject names accepted by the original conjunction.
  delete merged.additionalProperties;
  // A tuple tail applies past its own object's positions. Beside a different
  // number of positions it would constrain elements the original did not.
  for (const [key, owner] of tails)
    if (tuplePositions(owner)?.length !== tuplePositions(merged)?.length)
      delete merged[key];
  return merged;
};

/** Conjoin a keyword both the parent and an `allOf` member set. */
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

/** Keywords that constrain only the elements past a tuple's positions. */
const TUPLE_TAIL_KEYS = ["items", "additionalItems"] as const;

/** Positional element schemas (2020-12 `prefixItems` or draft-07 `items`). */
const tuplePositions = (schema: Schema): readonly unknown[] | undefined =>
  Array.isArray(schema.prefixItems)
    ? schema.prefixItems
    : Array.isArray(schema.items)
      ? schema.items
      : undefined;

/** Whether `key` constrains only the elements past `schema`'s positions. */
const isTupleTail = (schema: Schema, key: string): boolean =>
  (key === "additionalItems" && Array.isArray(schema.items)) ||
  (key === "items" &&
    Array.isArray(schema.prefixItems) &&
    !Array.isArray(schema.items));
