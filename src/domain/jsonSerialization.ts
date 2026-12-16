import { Budget } from "./budget.js";
import { jsonControlEscapeLength } from "./jsonStringByteLength.js";
import { isImmutableJsonSnapshot } from "./immutableJson.js";
import { splitsSurrogatePair } from "../kernel/hasUnpairedSurrogate.js";

/** Exact UTF-16 code units of a JSON string, including escaping and quotes. */
export const jsonStringCodeUnits = (value: string): number => {
  let length = value.length + 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 34 || code === 92) length += 1;
    else if (code < 32) length += jsonControlEscapeLength(code) - 1;
    else if (code >= 0xd800 && code <= 0xdfff) {
      if (splitsSurrogatePair(value, index + 1)) index += 1;
      else length += 5;
    }
  }
  return length;
};

/** Values omitted from a JSON object's properties. */
export const isJsonOmittedValue = (value: unknown): boolean =>
  value === undefined ||
  typeof value === "function" ||
  typeof value === "symbol";

/** Encode ordinary JSON as bounded string parts without a document-sized allocation. */
export function* jsonParts(value: unknown, pretty = false): Generator<string> {
  yield* encodeValue(value, pretty, false);
}

/** Exact UTF-8 JSON bytes up to the budget, or a count that exceeds it. */
export const jsonByteLength = (
  value: unknown,
  maximum = Number.POSITIVE_INFINITY,
): number => {
  let bytes = 0;
  for (const part of jsonParts(value)) {
    bytes += Buffer.byteLength(part, "utf8");
    if (bytes > maximum) break;
  }
  return bytes;
};

/** Exact UTF-16 code units of ordinary JSON without allocating the whole document. */
export const jsonTextCodeUnits = (value: unknown): number => {
  let length = 0;
  for (const part of jsonParts(value)) length += part.length;
  return length;
};

/** Encode validated JSON with canonical key ordering without allocating the whole document. */
export function* canonicalJsonParts(value: unknown): Generator<string> {
  yield* encodeValue(value, false, true);
}

const validateRemainingJson = (
  frames: ContainerFrame[],
  ancestors: Set<object>,
  pending?: unknown,
  hasPending = false,
): void => {
  while (true) {
    if (hasPending) {
      hasPending = false;
      if (typeof pending !== "object" || pending === null) {
        if (!isValidJsonScalar(pending))
          throw new TypeError("JSON output requires ordinary JSON values");
      } else {
        if (ancestors.has(pending))
          throw new TypeError("JSON output contains a circular reference");
        if (!isImmutableJsonSnapshot(pending))
          frames.push(openContainer(pending, frames.length, ancestors, false));
      }
    }
    const frame = frames.at(-1);
    if (frame === undefined) return;
    if (!advanceMember(frame)) {
      ancestors.delete(frame.value);
      frames.pop();
      continue;
    }
    pending = frame.memberItem;
    hasPending = true;
  }
};

/** Compare ordinary JSON text iteratively, fast-pathing identical immutable subtrees. */
export const equalJsonText = (left: unknown, right: unknown): boolean => {
  const ancestorsLeft = new Set<object>();
  const ancestorsRight = new Set<object>();
  const leftFrames: ContainerFrame[] = [];
  const rightFrames: ContainerFrame[] = [];
  const finishMismatch = (
    pendingA?: unknown,
    hasA = false,
    pendingB?: unknown,
    hasB = false,
  ): false => {
    validateRemainingJson(leftFrames, ancestorsLeft, pendingA, hasA);
    validateRemainingJson(rightFrames, ancestorsRight, pendingB, hasB);
    return false;
  };
  let pendingLeft = left;
  let pendingRight = right;
  let hasPending = true;

  while (true) {
    if (hasPending) {
      hasPending = false;
      const a = pendingLeft;
      const b = pendingRight;
      const objA = typeof a === "object" && a !== null;
      const objB = typeof b === "object" && b !== null;
      if (!objA && !objB) {
        if (!isValidJsonScalar(a) || !isValidJsonScalar(b))
          throw new TypeError("JSON output requires ordinary JSON values");
        if (a !== b) return finishMismatch();
      } else if (objA && objB) {
        if (ancestorsLeft.has(a) || ancestorsRight.has(b))
          throw new TypeError("JSON output contains a circular reference");
        if (!(a === b && isImmutableJsonSnapshot(a))) {
          const frameA = openContainer(
            a,
            leftFrames.length,
            ancestorsLeft,
            false,
          );
          const frameB = openContainer(
            b,
            rightFrames.length,
            ancestorsRight,
            false,
          );
          leftFrames.push(frameA);
          rightFrames.push(frameB);
          if (frameA.array !== frameB.array) return finishMismatch();
        }
      } else {
        return finishMismatch(a, true, b, true);
      }
    }

    const frameA = leftFrames.at(-1);
    const frameB = rightFrames.at(-1);
    if (frameA === undefined || frameB === undefined) return true;
    const hasA = advanceMember(frameA);
    const hasB = advanceMember(frameB);
    if (!hasA || !hasB) {
      if (hasA !== hasB)
        return finishMismatch(frameA.memberItem, hasA, frameB.memberItem, hasB);
      ancestorsLeft.delete(frameA.value);
      ancestorsRight.delete(frameB.value);
      leftFrames.pop();
      rightFrames.pop();
      continue;
    }
    if (frameA.memberKey !== frameB.memberKey)
      return finishMismatch(frameA.memberItem, true, frameB.memberItem, true);
    pendingLeft = frameA.memberItem;
    pendingRight = frameB.memberItem;
    hasPending = true;
  }
};

const isValidJsonScalar = (value: unknown): boolean =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));

/** Buffer JSON parts while preserving complete UTF-16 surrogate pairs. */
export function* bufferedJsonParts(parts: Iterable<string>): Generator<string> {
  let buffer = "";
  for (const part of parts) {
    if (buffer.length + part.length > 64 * 1024 && buffer !== "") {
      yield buffer;
      buffer = "";
    }
    buffer += part;
  }
  if (buffer !== "") yield buffer;
}

const STRING_CHUNK_CHARACTERS = 8192;

/** Reuse short JSON keys within one document, up to one string chunk of text. */
export class JsonKeyEncoder {
  readonly #keys = new Map<string, string>();
  readonly #budget = new Budget(STRING_CHUNK_CHARACTERS);

  constructor(private readonly suffix = "") {}

  encode(key: string): string | undefined {
    if (key.length > STRING_CHUNK_CHARACTERS) return undefined;
    const saved = this.#keys.get(key);
    if (saved !== undefined) return saved;
    const text = JSON.stringify(key) + this.suffix;
    if (this.#budget.tryCharge(text.length)) this.#keys.set(key, text);
    return text;
  }

  clear(): void {
    this.#keys.clear();
    this.#budget.restore(0);
  }
}

/** Keep a surrogate pair in the same JSON.stringify and UTF-8 write. */
export const jsonStringChunkEnd = (value: string, start: number): number => {
  const end = Math.min(start + STRING_CHUNK_CHARACTERS, value.length);
  return splitsSurrogatePair(value, end) ? end - 1 : end;
};

function* encodeLongString(value: string): Generator<string> {
  yield '"';
  for (let start = 0; start < value.length;) {
    const end = jsonStringChunkEnd(value, start);
    yield JSON.stringify(value.slice(start, end)).slice(1, -1);
    start = end;
  }
  yield '"';
}

/** Encoded text accumulated before it is yielded as one part. */
const PART_CHARACTERS = 16 * 1024;

const INDENT_SPACES = " ".repeat(PART_CHARACTERS);

interface ContainerFrame {
  readonly value: object;
  readonly array: boolean;
  readonly keys: readonly string[] | undefined;
  readonly count: number;
  readonly depth: number;
  index: number;
  written: number;
  memberKey: string | undefined;
  memberItem: unknown;
}

/** Encoded text of a scalar, or undefined for a container or a long string. */
const scalarText = (value: unknown): string | undefined => {
  if (typeof value === "string")
    return value.length <= STRING_CHUNK_CHARACTERS
      ? JSON.stringify(value)
      : undefined;
  if (value === null) return "null";
  return isValidJsonScalar(value) ? String(value) : undefined;
};

const openContainer = (
  value: unknown,
  depth: number,
  ancestors: Set<object>,
  canonical: boolean,
): ContainerFrame => {
  if (typeof value !== "object" || value === null)
    throw new TypeError("JSON output requires ordinary JSON values");
  if (ancestors.has(value))
    throw new TypeError("JSON output contains a circular reference");
  const array = Array.isArray(value);
  if (!array && Object.prototype.toString.call(value) !== "[object Object]")
    throw new TypeError("JSON output requires ordinary JSON objects");
  ancestors.add(value);
  const keys = array ? undefined : Object.keys(value);
  if (canonical) keys?.sort();
  const count = array ? value.length : (keys?.length ?? 0);
  return {
    value,
    array,
    keys,
    count,
    depth,
    index: 0,
    written: 0,
    memberKey: undefined,
    memberItem: undefined,
  };
};

/** Advance to the next written member in-place, avoiding per-member object allocations. */
const advanceMember = (frame: ContainerFrame): boolean => {
  while (frame.index < frame.count) {
    const index = frame.index;
    frame.index += 1;
    if (frame.array) {
      frame.memberKey = undefined;
      frame.memberItem = (frame.value as readonly unknown[])[index];
      return true;
    }
    const key = frame.keys?.[index];
    if (key === undefined)
      throw new TypeError("JSON object changed during serialization");
    const item: unknown = (frame.value as Readonly<Record<string, unknown>>)[
      key
    ];
    // Incur's filter can select inherited methods. Match native JSON's
    // omission without eagerly reading the rest of a bounded result.
    if (!isJsonOmittedValue(item)) {
      frame.memberKey = key;
      frame.memberItem = item;
      return true;
    }
  }
  frame.memberKey = undefined;
  frame.memberItem = undefined;
  return false;
};

/**
 * Encode iteratively into bounded parts. Recursive `yield*` delegation passed
 * every token through one generator frame per nesting level, which dominated
 * the cost of writing large nested results.
 */
function* encodeValue(
  root: unknown,
  pretty: boolean,
  canonical: boolean,
): Generator<string> {
  const ancestors = new Set<object>();
  const stack: ContainerFrame[] = [];
  let buffer = "";
  let keys: JsonKeyEncoder | undefined;
  let pending: unknown = root;
  let hasPending = true;
  while (true) {
    if (hasPending) {
      hasPending = false;
      const text = scalarText(pending);
      if (text !== undefined) buffer += text;
      else if (typeof pending === "string") {
        // A long string is split into surrogate-safe parts of its own.
        if (buffer !== "") yield buffer;
        buffer = "";
        yield* encodeLongString(pending);
      } else {
        const frame = openContainer(
          pending,
          stack.length,
          ancestors,
          canonical,
        );
        // Object rows often have identical keys. Keep scalar and flat-object
        // output free of a per-document map.
        if (keys === undefined && !frame.array && stack.at(-1)?.array)
          keys = new JsonKeyEncoder();
        stack.push(frame);
        buffer += frame.array ? "[" : "{";
      }
    }
    if (buffer.length >= PART_CHARACTERS) {
      yield buffer;
      buffer = "";
    }
    const frame = stack.at(-1);
    if (frame === undefined) break;
    const hasMember = advanceMember(frame);
    if (hasMember && frame.written > 0) buffer += ",";
    if (pretty && (hasMember || frame.written > 0)) {
      if (buffer.length === PART_CHARACTERS) {
        yield buffer;
        buffer = "";
      }
      buffer += "\n";
      let spaces = 2 * (frame.depth + (hasMember ? 1 : 0));
      // Deep indentation can itself fill several parts. Reuse one whitespace
      // block so neither the string allocation nor its retention grows with depth.
      while (buffer.length + spaces >= PART_CHARACTERS) {
        const available = PART_CHARACTERS - buffer.length;
        yield buffer + INDENT_SPACES.slice(0, available);
        buffer = "";
        spaces -= available;
      }
      buffer += INDENT_SPACES.slice(0, spaces);
    }
    if (!hasMember) {
      buffer += frame.array ? "]" : "}";
      ancestors.delete(frame.value);
      stack.pop();
      continue;
    }
    if (frame.memberKey !== undefined) {
      const key =
        keys === undefined
          ? scalarText(frame.memberKey)
          : keys.encode(frame.memberKey);
      if (key !== undefined) buffer += key;
      else {
        if (buffer !== "") yield buffer;
        buffer = "";
        yield* encodeLongString(frame.memberKey);
      }
      buffer += pretty ? ": " : ":";
    }
    frame.written += 1;
    pending = frame.memberItem;
    hasPending = true;
  }
  if (buffer !== "") yield buffer;
}
