import { createHash } from "node:crypto";
import { JsonKeyEncoder } from "./jsonSerialization.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

export const digestCanonicalValue = (
  value: unknown,
  context = "Comparison",
): string => {
  if (typeof value === "number" && !Number.isFinite(value))
    throw new CanonicalDigestError(Number.isNaN(value) ? "nan" : "infinity");
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined)
      throw new TypeError(`${context} could not canonicalize data`);
    return sha256Hex(encoded);
  }
  const hash = createHash("sha256");
  let buffered = "";
  const flush = (): void => {
    if (buffered.length === 0) return;
    hash.update(buffered);
    buffered = "";
  };
  const emit = (part: string): void => {
    if (part.length >= 8192) {
      flush();
      hash.update(part);
      return;
    }
    buffered += part;
    if (buffered.length >= 8192) flush();
  };
  const encoded = emitCanonical(value, emit, new Set());
  if (!encoded) throw new TypeError(`${context} could not canonicalize data`);
  flush();
  return hash.digest("hex");
};

export const prefixedCanonicalId = (prefix: string, facts: unknown): string =>
  `${prefix}_${digestCanonicalValue(facts)}`;

export const serializeCanonicalValue = (value: unknown): string | undefined => {
  let text = "";
  const encoded = emitCanonical(
    value,
    (part) => {
      text += part;
    },
    new Set(),
  );
  return encoded ? text : undefined;
};

export const canonicalJsonSerializer =
  <Value = unknown>(failureMessage: string) =>
  (value: Value): string => {
    const text = serializeCanonicalValue(value);
    if (text === undefined) throw new TypeError(failureMessage);
    return text;
  };

type Emit = (part: string) => void;

export class CanonicalDigestError extends Error {
  readonly _tag = "CanonicalDigestError";

  constructor(readonly code: "nan" | "infinity" | "circular") {
    super(
      {
        nan: "NaN is not allowed",
        infinity: "Infinity is not allowed",
        circular: "Circular reference detected",
      }[code],
    );
    this.name = "CanonicalDigestError";
  }
}

const MAX_CACHED_ROW_KEYS = 64;

class CanonicalRowKeys extends JsonKeyEncoder {
  readonly #orders: Array<
    | {
        readonly observed: readonly string[];
        readonly sorted: readonly string[];
      }
    | undefined
  > = [];

  order(keys: string[]): readonly string[] {
    if (keys.length > MAX_CACHED_ROW_KEYS) return keys.sort();
    const known = this.#orders[keys.length];
    if (known !== undefined) {
      return keys.every((key, index) => key === known.observed[index])
        ? known.sorted
        : keys.sort();
    }
    const sorted = keys.toSorted();
    this.#orders[keys.length] = { observed: keys, sorted };
    return sorted;
  }
}

const emitCanonical = (
  value: unknown,
  emit: Emit,
  ancestors: Set<object>,
  rowKeys?: CanonicalRowKeys,
): boolean => {
  if (typeof value === "number" && !Number.isFinite(value))
    throw new CanonicalDigestError(Number.isNaN(value) ? "nan" : "infinity");
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) return false;
    emit(encoded);
    return true;
  }
  if (ancestors.has(value)) throw new CanonicalDigestError("circular");
  ancestors.add(value);
  try {
    if ("toJSON" in value && typeof value.toJSON === "function") {
      const normalized: unknown = value.toJSON();
      return emitCanonical(normalized, emit, ancestors, rowKeys);
    }
    if (Array.isArray(value)) {
      emit("[");
      const length = value.length;
      let keys = rowKeys;
      for (let index = 0; index < length; index += 1) {
        if (index > 0) emit(",");
        if (!(index in value)) continue;
        const item: unknown = value[index];
        if (
          keys === undefined &&
          length > 1 &&
          item !== null &&
          typeof item === "object"
        )
          keys = new CanonicalRowKeys();
        emitCanonical(
          item === undefined || typeof item === "symbol" ? null : item,
          emit,
          ancestors,
          keys,
        );
      }
      emit("]");
    } else {
      emit("{");
      let first = true;
      const record = value as Readonly<Record<string, unknown>>;
      const keys = Object.keys(record);
      if (keys.length === 2) {
        if (keys[0]! > keys[1]!) {
          const firstKey = keys[0]!;
          keys[0] = keys[1]!;
          keys[1] = firstKey;
        }
      }
      const ordered =
        keys.length > 2 ? (rowKeys?.order(keys) ?? keys.sort()) : keys;
      for (let index = 0; index < ordered.length; index += 1) {
        const key = ordered[index]!;
        if (record[key] === undefined || typeof record[key] === "symbol")
          continue;
        const item: unknown = record[key];
        if (!first) emit(",");
        first = false;
        emit(rowKeys?.encode(key) ?? JSON.stringify(key));
        emit(":");
        if (!emitCanonical(item, emit, ancestors, rowKeys)) emit("undefined");
      }
      emit("}");
    }
    return true;
  } finally {
    ancestors.delete(value);
  }
};
