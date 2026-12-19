import { compareNumber, isInteger, isSafeNumber } from "lossless-json";
import { ownedJsonValueSchema, type JsonValue } from "./jsonValue.js";
import { safeParseJson } from "./safeJson.js";

export const recordedJsonNumber = (source: string): number | null => {
  const value = Number(source);
  if (isSafeNumber(source)) return value;
  return Number.isFinite(value) &&
    Number.isInteger(value) &&
    !isInteger(source) &&
    compareNumber(source, String(value)) === 0
    ? value
    : null;
};

export const isExactJsonNumber = (
  value: number,
  source: string | undefined,
): boolean => {
  if (
    source === undefined ||
    Object.is(value, -0) ||
    recordedJsonNumber(source) === null
  )
    return false;
  const serialized = String(value);
  return source === serialized || recordedJsonNumber(serialized) !== null;
};

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const MINUS = 0x2d;
const PLUS = 0x2b;
const DOT = 0x2e;
const ZERO = 0x30;
const NINE = 0x39;
const UPPER_E = 0x45;
const LOWER_E = 0x65;

const textHasOnlyExactNumbers = (text: string): boolean => {
  const length = text.length;
  let index = 0;
  while (index < length) {
    const code = text.charCodeAt(index);
    if (code === QUOTE) {
      index += 1;
      while (index < length) {
        const inner = text.charCodeAt(index);
        if (inner === BACKSLASH) index += 2;
        else if (inner === QUOTE) break;
        else index += 1;
      }
      index += 1;
      continue;
    }
    if (code !== MINUS && (code < ZERO || code > NINE)) {
      index += 1;
      continue;
    }
    const start = index;
    index += 1;
    while (index < length) {
      const next = text.charCodeAt(index);
      if (
        (next >= ZERO && next <= NINE) ||
        next === DOT ||
        next === LOWER_E ||
        next === UPPER_E ||
        next === PLUS ||
        next === MINUS
      )
        index += 1;
      else break;
    }
    const token = text.slice(start, index);
    if (!isExactJsonNumber(Number(token), token)) return false;
  }
  return true;
};

export const parseExactJson = (text: string): JsonValue | undefined => {
  const parsed = safeParseJson(text);
  if (!parsed.ok) return undefined;
  let value: unknown = parsed.value;
  if (!textHasOnlyExactNumbers(text)) {
    const exact = safeParseJson(text, (_key, member, context) => {
      if (
        typeof member === "number" &&
        !isExactJsonNumber(member, context?.source)
      )
        throw new RangeError(
          "JSON numeric conversion would lose recorded data",
        );
      return member;
    });
    if (!exact.ok) return undefined;
    value = exact.value;
  }
  const owned = ownedJsonValueSchema.safeParse(value);
  return owned.success ? owned.data : undefined;
};
