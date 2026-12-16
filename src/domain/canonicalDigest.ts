import { createHash, hash, type Hash } from "node:crypto";
import { JsonKeyEncoder } from "./jsonSerialization.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

/** Streaming SHA-256 over the canonical bytes used by stored REA evidence. */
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
  let streamingHash: Hash | undefined;
  // Batch small emitted parts to cut hash.update crossings. A large part is
  // hashed as is: appending it to the buffer would hold a second copy of it
  // while the concatenation flattens. Flush cuts only at part boundaries, so
  // the hashed byte stream is unchanged.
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
  const encoded = emitCanonical(value, emit, new Set());
  if (!encoded) throw new TypeError(`${context} could not canonicalize data`);
  if (streamingHash === undefined) return hash("sha256", buffered, "hex");
  flush();
  return streamingHash.digest("hex");
};

/** Attach a caller-selected identity prefix to the canonical digest of its facts. */
export const prefixedCanonicalId = (prefix: string, facts: unknown): string =>
  `${prefix}_${digestCanonicalValue(facts)}`;

/** Preserve existing evidence identities, including escaped unpaired UTF-16. */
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

/** Serialize a required JSON value with the caller's diagnostic when no text can be produced. */
export const canonicalJsonSerializer =
  <Value = unknown>(failureMessage: string) =>
  (value: Value): string => {
    const text = serializeCanonicalValue(value);
    if (text === undefined) throw new TypeError(failureMessage);
    return text;
  };

type Emit = (part: string) => void;

/** Canonical-JSON refusal. The code is the stable identity. */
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

const emitCanonical = (
  value: unknown,
  emit: Emit,
  ancestors: Set<object>,
  rowKeys?: JsonKeyEncoder,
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
        // Preserve canonicalize's sparse-array and unsupported-value behavior.
        if (!(index in value)) continue;
        const item: unknown = value[index];
        if (
          keys === undefined &&
          length > 1 &&
          item !== null &&
          typeof item === "object"
        )
          keys = new JsonKeyEncoder();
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
      } else if (keys.length > 2) {
        // Match canonicalize/RFC 8785, including supplementary-plane keys.
        keys.sort();
      }
      for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index]!;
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
