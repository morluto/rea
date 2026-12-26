import { Budget } from "./budget.js";
import {
  jsonControlEscapeLength,
  jsonEscapeOrSurrogateIndex,
  jsonStringByteLength,
  jsonStringChunkEnd,
  JSON_STRING_CHUNK_CODE_UNITS,
} from "./jsonStringByteLength.js";
import { isImmutableJsonSnapshot } from "./immutableJson.js";
import { splitsSurrogatePair } from "../kernel/hasUnpairedSurrogate.js";

export const jsonStringCodeUnits = (value: string): number => {
  let length = value.length + 2;
  let index = value.length >= 32 ? jsonEscapeOrSurrogateIndex(value) : 0;
  while (value.length - index >= JSON_STRING_CHUNK_CODE_UNITS) {
    const end = jsonStringChunkEnd(value, index);
    const part = value.slice(index, end);
    const extra = JSON.stringify(part).length - 2 - part.length;
    length += extra;
    index = end;
    if (extra >= part.length) break;
  }
  for (; index < value.length; index += 1) {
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

export const isJsonOmittedValue = (value: unknown): boolean =>
  value === undefined ||
  typeof value === "function" ||
  typeof value === "symbol";

export function* jsonParts(value: unknown, pretty = false): Generator<string> {
  yield* encodeValue(value, pretty, false);
}

export const jsonByteLength = (
  value: unknown,
  maximum = Number.POSITIVE_INFINITY,
): number => {
  const text = scalarText(value);
  if (text !== undefined) return Buffer.byteLength(text, "utf8");
  if (typeof value === "string") {
    if (maximum < 1) return 1;
    return measureString(value, "bytes", maximum);
  }
  return measureJson(value, "bytes", maximum);
};

export const jsonTextCodeUnits = (value: unknown): number => {
  const text = scalarText(value);
  if (text !== undefined) return text.length;
  return measureJson(value, "units", Number.POSITIVE_INFINITY);
};

const measureString = (
  value: string,
  unit: "bytes" | "units",
  maximum: number,
): number => {
  if (unit === "bytes" && maximum !== Number.POSITIVE_INFINITY)
    return value.length + 2 > maximum
      ? value.length + 2
      : jsonStringByteLength(value, maximum);
  if (value.length <= JSON_STRING_CHUNK_CODE_UNITS)
    return unit === "bytes"
      ? jsonStringByteLength(value, maximum)
      : jsonStringCodeUnits(value);
  let size = 0;
  for (const part of encodeLongString(value)) {
    size += unit === "bytes" ? Buffer.byteLength(part, "utf8") : part.length;
  }
  return size;
};

const MAX_CACHED_ROW_KEYS = 64;
const MAX_SIZED_KEY_UNITS = JSON_STRING_CHUNK_CODE_UNITS / MAX_CACHED_ROW_KEYS;

const measureJson = (
  root: unknown,
  unit: "bytes" | "units",
  maximum: number,
): number => {
  const ancestors = new Set<object>();
  const frames: ContainerFrame[] = [];
  const measured: { value: object; start: number; size: number }[] = [];
  let columns: { key: string; size: number }[] | undefined;
  const sizeKey = (key: string, column: number, remaining: number): number => {
    const saved = columns?.[column];
    if (saved?.key === key && saved.size <= remaining) return saved.size;
    const size = measureString(key, unit, remaining);
    if (
      saved === undefined &&
      frames.length > 1 &&
      frames[frames.length - 2]!.array &&
      column < MAX_CACHED_ROW_KEYS &&
      key.length <= MAX_SIZED_KEY_UNITS &&
      size <= remaining
    )
      (columns ??= [])[column] = { key, size };
    return size;
  };

  let enclosingSnapshot: ContainerFrame | undefined;
  let size = 0;
  let pending = root;
  while (true) {
    if (typeof pending === "string")
      size += measureString(pending, unit, maximum - size);
    else if (isValidJsonScalar(pending)) size += String(pending).length;
    else {
      const depth = frames.length;
      const previous = measured[depth];
      if (previous !== undefined && previous.value === pending) {
        size += previous.size;
      } else {
        const frame = openContainer(pending, depth, ancestors, false);
        frames.push(frame);
        if (
          enclosingSnapshot === undefined &&
          isImmutableJsonSnapshot(frame.value)
        )
          enclosingSnapshot = frame;
        if (enclosingSnapshot !== undefined && previous !== undefined) {
          previous.value = frame.value;
          previous.start = size;
        } else if (enclosingSnapshot !== undefined) {
          measured[depth] = { value: frame.value, start: size, size: 0 };
        }
        size += 2;
      }
    }
    while (true) {
      const frame = frames.at(-1);
      if (frame === undefined || size > maximum) return size;
      if (advanceMember(frame)) {
        if (frame.written++ > 0) size++;
        if (frame.memberKey !== undefined)
          size +=
            sizeKey(frame.memberKey, frame.written - 1, maximum - size) + 1;
        if (size > maximum) return size;
        pending = frame.memberItem;
        break;
      }
      if (enclosingSnapshot !== undefined) {
        const entry = measured[frame.depth]!;
        entry.size = size - entry.start;
        if (frame === enclosingSnapshot) enclosingSnapshot = undefined;
      }
      ancestors.delete(frame.value);
      frames.pop();
    }
  }
};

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

export class JsonKeyEncoder {
  readonly #keys = new Map<string, string>();
  readonly #budget = new Budget(JSON_STRING_CHUNK_CODE_UNITS);

  #orders:
    | Array<
        | {
            readonly observed: readonly string[];
            readonly sorted: readonly string[];
          }
        | undefined
      >
    | undefined;

  constructor(readonly suffix: "" | ":" = "") {}

  order(keys: string[]): readonly string[] {
    if (keys.length > MAX_CACHED_ROW_KEYS) return keys.sort();
    const orders = (this.#orders ??= []);
    const known = orders[keys.length];
    if (known !== undefined) {
      for (let index = 0; index < keys.length; index++) {
        if (keys[index] !== known.observed[index]) return keys.sort();
      }
      return known.sorted;
    }
    const units = keys.reduce((total, key) => total + key.length + 1, 0);
    if (!this.#budget.tryCharge(units)) return keys.sort();
    const sorted = Object.freeze(keys.toSorted());
    orders[keys.length] = { observed: keys.slice(), sorted };
    return sorted;
  }

  encode(key: string): string | undefined {
    if (key.length > JSON_STRING_CHUNK_CODE_UNITS) return undefined;
    const saved = this.#keys.get(key);
    if (saved !== undefined) return saved;
    const text = JSON.stringify(key) + this.suffix;
    if (this.#budget.tryCharge(text.length)) this.#keys.set(key, text);
    return text;
  }

  clear(): void {
    this.#keys.clear();
    this.#orders = undefined;
    this.#budget.restore(0);
  }
}

function* encodeLongString(value: string): Generator<string> {
  yield '"';
  for (let start = 0; start < value.length;) {
    const end = jsonStringChunkEnd(value, start);
    yield JSON.stringify(value.slice(start, end)).slice(1, -1);
    start = end;
  }
  yield '"';
}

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

const scalarText = (value: unknown): string | undefined => {
  if (typeof value === "string")
    return value.length <= JSON_STRING_CHUNK_CODE_UNITS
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
  rowKeys?: JsonKeyEncoder,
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
  const ordered =
    canonical && keys !== undefined && keys.length > 1
      ? (rowKeys?.order(keys) ?? keys.sort())
      : keys;
  const count = array ? value.length : (keys?.length ?? 0);
  return {
    value,
    array,
    keys: ordered,
    count,
    depth,
    index: 0,
    written: 0,
    memberKey: undefined,
    memberItem: undefined,
  };
};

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
        if (buffer !== "") yield buffer;
        buffer = "";
        yield* encodeLongString(pending);
      } else {
        const frame = openContainer(
          pending,
          stack.length,
          ancestors,
          canonical,
          keys,
        );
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
