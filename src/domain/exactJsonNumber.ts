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

export const parseExactJson = (text: string): JsonValue | undefined => {
  const parsed = safeParseJson(text, (_key, value, context) => {
    if (typeof value === "number" && !isExactJsonNumber(value, context?.source))
      throw new RangeError("JSON numeric conversion would lose recorded data");
    return value;
  });
  if (!parsed.ok) return undefined;
  const value = ownedJsonValueSchema.safeParse(parsed.value);
  return value.success ? value.data : undefined;
};
