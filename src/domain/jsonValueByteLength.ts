import type { JsonValue } from "./jsonValue.js";
import { jsonStringByteLength } from "./jsonStringByteLength.js";

const rememberedByteLengths = new WeakMap<object, number>();

export const rememberJsonValueByteLength = (
  frozenRoot: object,
  bytes: number,
): void => {
  rememberedByteLengths.set(frozenRoot, bytes);
};

const ROW_KEY_CACHE_ENTRIES = 64;
const ROW_KEY_CACHE_BYTES = 64;

const measureStringBytes = (value: string, budget: number): number =>
  value.length + 2 > budget
    ? Math.max(2, Math.floor(budget) + 1)
    : jsonStringByteLength(value, budget);

const measureJsonValueBytes = (
  value: JsonValue,
  budget: number,
  keyLengths?: Map<string, number>,
): number => {
  if (typeof value === "string") return measureStringBytes(value, budget);
  if (Array.isArray(value)) {
    let bytes = 2 + Math.max(0, value.length - 1);
    for (let index = 0; index < value.length && bytes <= budget; index++) {
      bytes += measureJsonValueBytes(value[index]!, budget - bytes, keyLengths);
    }
    return bytes;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    let bytes = 2 + Math.max(0, keys.length - 1);
    for (const key of keys) {
      if (bytes > budget) break;
      const remaining = budget - bytes;
      const cached = keyLengths?.get(key);
      const keyBytes = cached ?? measureStringBytes(key, remaining);
      if (
        cached === undefined &&
        keyLengths !== undefined &&
        keyBytes <= remaining &&
        keyBytes <= ROW_KEY_CACHE_BYTES &&
        keyLengths.size < ROW_KEY_CACHE_ENTRIES
      )
        keyLengths.set(key, keyBytes);
      bytes += keyBytes + 1;
      if (bytes <= budget)
        bytes += measureJsonValueBytes(value[key]!, budget - bytes, keyLengths);
    }
    return bytes;
  }
  return typeof value === "number" && !Number.isFinite(value)
    ? 4
    : String(value).length;
};

const measuredOrRemembered = (
  value: JsonValue,
  budget: number,
  keyLengths?: Map<string, number>,
): number =>
  (typeof value === "object" && value !== null
    ? rememberedByteLengths.get(value)
    : undefined) ?? measureJsonValueBytes(value, budget, keyLengths);

export const jsonValueByteLength = (
  value: JsonValue,
  budget = Number.POSITIVE_INFINITY,
): number => measuredOrRemembered(value, budget);

export const createJsonValueByteSizer = () => {
  const keyLengths = new Map<string, number>();
  return (value: JsonValue, budget = Number.POSITIVE_INFINITY): number =>
    measuredOrRemembered(value, budget, keyLengths);
};
