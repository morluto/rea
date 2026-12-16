import type { JsonValue } from "./jsonValue.js";
import { jsonStringByteLength } from "./jsonStringByteLength.js";

const rememberedByteLengths = new WeakMap<object, number>();

export const rememberJsonValueByteLength = (
  frozenRoot: object,
  bytes: number,
): void => {
  rememberedByteLengths.set(frozenRoot, bytes);
};

const measureJsonValueBytes = (value: JsonValue, budget: number): number => {
  if (typeof value === "string") return jsonStringByteLength(value, budget);
  if (Array.isArray(value)) {
    let bytes = 2 + Math.max(0, value.length - 1);
    for (let index = 0; index < value.length && bytes <= budget; index++) {
      bytes += measureJsonValueBytes(value[index]!, budget - bytes);
    }
    return bytes;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    let bytes = 2 + Math.max(0, keys.length - 1);
    for (const key of keys) {
      if (bytes > budget) break;
      bytes += jsonStringByteLength(key, budget - bytes) + 1;
      if (bytes <= budget)
        bytes += measureJsonValueBytes(value[key]!, budget - bytes);
    }
    return bytes;
  }
  return typeof value === "number" && !Number.isFinite(value)
    ? 4
    : String(value).length;
};

export const jsonValueByteLength = (
  value: JsonValue,
  budget = Number.POSITIVE_INFINITY,
): number =>
  (typeof value === "object" && value !== null
    ? rememberedByteLengths.get(value)
    : undefined) ?? measureJsonValueBytes(value, budget);
