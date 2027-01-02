import { isProxy } from "node:util/types";

import type { JsonValue } from "./jsonValue.js";

const immutableSnapshots = new WeakSet<object>();
type SnapshotEntry =
  | { readonly value: unknown; readonly exiting: false }
  | {
      readonly value: object;
      readonly exiting: true;
      readonly keys: string[];
      remaining: number;
    };

export const isImmutableJsonSnapshot = (value: unknown): value is JsonValue =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value)) ||
  (typeof value === "object" && immutableSnapshots.has(value));

export const cachedImmutableJsonIndex = <Snapshot extends object, Index>(
  build: (snapshot: Snapshot) => Index,
): ((snapshot: Snapshot) => Index | undefined) => {
  const indexes = new WeakMap<Snapshot, Index>();
  return (snapshot) => {
    if (!isImmutableJsonSnapshot(snapshot)) return undefined;
    let index = indexes.get(snapshot);
    if (index === undefined) {
      index = build(snapshot);
      indexes.set(snapshot, index);
    }
    return index;
  };
};

const isArrayIndex = (key: string, length: number): boolean => {
  const index = Number(key);
  return (
    Number.isInteger(index) &&
    index >= 0 &&
    index < length &&
    String(index) === key
  );
};

export const immutableJsonSnapshotMember = (
  snapshot: unknown,
  key: string,
): JsonValue | undefined => {
  if (
    typeof snapshot !== "object" ||
    snapshot === null ||
    !immutableSnapshots.has(snapshot)
  )
    return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(snapshot, key);
  if (descriptor === undefined || !Object.hasOwn(descriptor, "value"))
    return undefined;
  if (
    !descriptor.enumerable ||
    (Array.isArray(snapshot) && !isArrayIndex(key, snapshot.length))
  )
    return undefined;
  const member = descriptor.value as JsonValue;
  if (typeof member === "object" && member !== null)
    immutableSnapshots.add(member);
  return member;
};

export function* canBorrowParsedJsonSnapshotSteps(
  source: unknown,
  parsed: unknown,
  propertiesPerStep = 4096,
): Generator<void, boolean> {
  if (!isImmutableJsonSnapshot(source)) return false;
  if (Object.is(source, parsed)) return true;
  const pending: unknown[] = [source, parsed];
  const compared = new Map<object, object>();
  const targets = new Set<object>();
  let examined = 0;
  while (pending.length > 0) {
    const right = pending.pop();
    const left = pending.pop();
    if (
      typeof left !== "object" ||
      left === null ||
      typeof right !== "object" ||
      right === null
    ) {
      if (!Object.is(left, right)) return false;
      continue;
    }
    if (
      isProxy(right) ||
      Array.isArray(left) !== Array.isArray(right) ||
      Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)
    )
      return false;
    const previous = compared.get(left);
    if (previous !== undefined) {
      if (previous !== right) return false;
      continue;
    }
    if (targets.has(right)) return false;
    compared.set(left, right);
    targets.add(right);
    const keys = Reflect.ownKeys(left);
    if (keys.length !== Reflect.ownKeys(right).length) return false;
    for (const key of keys) {
      if (examined++ === propertiesPerStep) {
        examined = 1;
        yield;
      }
      if (typeof key !== "string") return false;
      const a = Object.getOwnPropertyDescriptor(left, key);
      const b = Object.getOwnPropertyDescriptor(right, key);
      if (
        a === undefined ||
        b === undefined ||
        !Object.hasOwn(a, "value") ||
        !Object.hasOwn(b, "value") ||
        a.enumerable !== b.enumerable
      )
        return false;
      const leftValue: unknown = a.value;
      const rightValue: unknown = b.value;
      if (typeof leftValue === "object" && leftValue !== null)
        pending.push(leftValue, rightValue);
      else if (!Object.is(leftValue, rightValue)) return false;
    }
  }
  return true;
}

export const canBorrowParsedJsonSnapshot = <Parsed>(
  source: unknown,
  parsed: Parsed,
): source is Parsed =>
  canBorrowParsedJsonSnapshotSteps(source, parsed, Infinity).next().value ===
  true;

const visitSnapshotEntry = (
  entry: SnapshotEntry,
  pending: SnapshotEntry[],
  ancestors: Set<object>,
  visited: Set<object>,
): object | undefined => {
  if (entry.exiting) {
    if (entry.remaining > 0) {
      const key = entry.keys[--entry.remaining]!;
      const descriptor = Object.getOwnPropertyDescriptor(entry.value, key);
      if (descriptor === undefined || !Object.hasOwn(descriptor, "value"))
        throw new TypeError(
          "Immutable JSON snapshots cannot contain accessors",
        );
      pending.push(entry);
      const child: unknown = descriptor.value;
      if (!isImmutableJsonSnapshot(child))
        pending.push({ value: child, exiting: false });
      return undefined;
    }
    const item = entry.value;
    ancestors.delete(item);
    visited.add(item);
    return item;
  }
  const item = entry.value;
  if (isImmutableJsonSnapshot(item)) return undefined;
  if (typeof item !== "object" || item === null)
    throw new TypeError("Immutable JSON snapshots require JSON values");
  if (ancestors.has(item))
    throw new TypeError(
      "Immutable JSON snapshots cannot contain circular references",
    );
  if (visited.has(item)) return undefined;
  ancestors.add(item);
  const keys = snapshotKeys(item);
  pending.push({ value: item, exiting: true, keys, remaining: keys.length });
  return item;
};

export const freezeJsonSnapshot = <T extends JsonValue>(value: T): T => {
  const pending: SnapshotEntry[] = [{ value, exiting: false }];
  const visited = new Set<object>();
  const ancestors = new Set<object>();
  const objects: object[] = [];
  while (pending.length > 0) {
    const entry = pending.pop();
    if (entry === undefined) break;
    const item = visitSnapshotEntry(entry, pending, ancestors, visited);
    if (item !== undefined && entry.exiting) objects.push(item);
  }
  for (const item of objects) Object.freeze(item);
  if (typeof value === "object" && value !== null)
    immutableSnapshots.add(value);
  return value;
};

type OwnedTreeFrame =
  | { readonly kind: "array"; readonly value: unknown[]; index: number }
  | {
      readonly kind: "object";
      readonly value: object;
      readonly keys: readonly string[];
      index: number;
    };

export const freezeOwnedJsonTreeSnapshot = <T extends JsonValue>(
  value: T,
): T => {
  const frames: OwnedTreeFrame[] = [];
  const ancestors = new Set<object>();
  const completed = new WeakSet<object>();
  const enter = (item: unknown): void => {
    if (isImmutableJsonSnapshot(item)) return;
    if (typeof item === "object" && item !== null && completed.has(item))
      return;
    if (typeof item !== "object" || item === null)
      throw new TypeError("Immutable JSON snapshots require JSON values");
    if (isProxy(item))
      throw new TypeError("Immutable JSON snapshots cannot contain proxies");
    if (ancestors.has(item))
      throw new TypeError(
        "Immutable JSON snapshots cannot contain circular references",
      );
    const isArray = Array.isArray(item);
    const prototype: unknown = Object.getPrototypeOf(item);
    if (!isArray && prototype !== Object.prototype && prototype !== null)
      throw new TypeError("Immutable JSON snapshots require ordinary objects");
    ancestors.add(item);
    if (isArray) frames.push({ kind: "array", value: item, index: 0 });
    else
      frames.push({
        kind: "object",
        value: item,
        keys: Object.keys(item),
        index: 0,
      });
  };
  enter(value);
  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    if (frame.kind === "array") {
      if (frame.index < frame.value.length) {
        const descriptor = Object.getOwnPropertyDescriptor(
          frame.value,
          frame.index,
        );
        if (descriptor === undefined || !Object.hasOwn(descriptor, "value"))
          throw new TypeError("Owned JSON trees require dense data arrays");
        frame.index += 1;
        enter(descriptor.value);
      } else {
        Object.freeze(frame.value);
        ancestors.delete(frame.value);
        completed.add(frame.value);
        frames.pop();
      }
    } else if (frame.index < frame.keys.length) {
      const key = frame.keys[frame.index]!;
      const descriptor = Object.getOwnPropertyDescriptor(frame.value, key);
      if (descriptor === undefined || !Object.hasOwn(descriptor, "value"))
        throw new TypeError(
          "Immutable JSON snapshots cannot contain accessors",
        );
      frame.index += 1;
      enter(descriptor.value);
    } else {
      Object.freeze(frame.value);
      ancestors.delete(frame.value);
      completed.add(frame.value);
      frames.pop();
    }
  }
  if (typeof value === "object" && value !== null)
    immutableSnapshots.add(value);
  return value;
};

export function* freezeOwnedJsonSnapshotSteps<T extends JsonValue>(
  value: T,
): Generator<void, T> {
  const pending: SnapshotEntry[] = [{ value, exiting: false }];
  const visited = new Set<object>();
  const ancestors = new Set<object>();
  let examined = 0;
  try {
    while (pending.length > 0) {
      if (examined++ === 4096) {
        examined = 0;
        yield;
      }
      const entry = pending.pop();
      if (entry === undefined) break;
      const item = visitSnapshotEntry(entry, pending, ancestors, visited);
      if (item !== undefined && !entry.exiting) Object.freeze(item);
    }
    if (typeof value === "object" && value !== null)
      immutableSnapshots.add(value);
    return value;
  } finally {
    pending.length = 0;
    visited.clear();
    ancestors.clear();
  }
}

const snapshotKeys = (item: object): string[] => {
  if (isProxy(item))
    throw new TypeError("Immutable JSON snapshots cannot contain proxies");
  const prototype: unknown = Object.getPrototypeOf(item);
  if (
    !Array.isArray(item) &&
    prototype !== Object.prototype &&
    prototype !== null
  )
    throw new TypeError("Immutable JSON snapshots require ordinary objects");
  const keys = Object.getOwnPropertyNames(item);
  if (Array.isArray(item) && keys[item.length] !== "length")
    throw new TypeError(
      "Immutable JSON snapshots cannot contain sparse arrays",
    );
  return keys;
};
