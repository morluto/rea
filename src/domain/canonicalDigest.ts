import { createHash, hash, type Hash } from "node:crypto";
import { JsonKeyEncoder } from "./jsonSerialization.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

export const createCanonicalKeyEncoder = (): JsonKeyEncoder =>
  new JsonKeyEncoder(":");

// Canonical key encoding and sorted key orders depend only on the string
// inputs. Keep one bounded cache so repeated small canonical ids (Evidence
// records, semantic nodes and relations) do not re-sort and re-escape the same
// fixed key shapes on every call.
let sharedKeyEncoder: JsonKeyEncoder | undefined;

const canonicalKeyEncoder = (): JsonKeyEncoder =>
  (sharedKeyEncoder ??= createCanonicalKeyEncoder());

export const digestCanonicalValue = (
  value: unknown,
  context = "Comparison",
  keys: JsonKeyEncoder = canonicalKeyEncoder(),
): string => {
  if (value === null || typeof value !== "object") {
    const encoded = canonicalScalarText(value);
    if (encoded === undefined)
      throw new TypeError(`${context} could not canonicalize data`);
    return sha256Hex(encoded);
  }
  let streamingHash: Hash | undefined;
  let buffered = "";
  const flush = (): void => {
    if (buffered.length === 0) return;
    (streamingHash ??= createHash("sha256")).update(buffered);
    buffered = "";
  };
  const emit = (part: string): void => {
    if (part.length >= 8192) {
      flush();
      (streamingHash ??= createHash("sha256")).update(part);
      return;
    }
    buffered += part;
    if (buffered.length >= 8192) flush();
  };
  const encoded = emitCanonical(value, emit, new Set(), keys);
  if (!encoded) throw new TypeError(`${context} could not canonicalize data`);
  if (streamingHash === undefined) return hash("sha256", buffered, "hex");
  flush();
  return streamingHash.digest("hex");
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
    canonicalKeyEncoder(),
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

export function canonicalScalarText(
  value: string | number | boolean | null,
): string;
export function canonicalScalarText(value: unknown): string | undefined;
export function canonicalScalarText(value: unknown): string | undefined {
  if (value === null) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new CanonicalDigestError(Number.isNaN(value) ? "nan" : "infinity");
    return String(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  return JSON.stringify(value);
}

const emitCanonical = (
  value: unknown,
  emit: Emit,
  ancestors: Set<object>,
  rowKeys?: JsonKeyEncoder,
): boolean => {
  if (value === null || typeof value !== "object") {
    const encoded = canonicalScalarText(value);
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
          keys = createCanonicalKeyEncoder();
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
      const keysIncludeSeparator = rowKeys?.suffix === ":";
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
        const encoded = rowKeys?.encode(key);
        emit(encoded ?? JSON.stringify(key));
        if (encoded === undefined || !keysIncludeSeparator) emit(":");
        if (!emitCanonical(item, emit, ancestors, rowKeys)) emit("undefined");
      }
      emit("}");
    }
    return true;
  } finally {
    ancestors.delete(value);
  }
};
