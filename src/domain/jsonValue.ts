import { types } from "node:util";
import { z } from "zod";
import { isImmutableJsonSnapshot } from "./immutableJson.js";
import { isRecord } from "../kernel/isRecord.js";
import { setJsonProperty } from "../kernel/setJsonProperty.js";

/** Maximum JSON nesting accepted before recursive result cloning. */
export const MAX_JSON_DEPTH = 1000;

/** JSON-safe value shared by domain, application, and adapter boundaries. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * Structural equality for admitted JSON. Object keys are unordered, array
 * elements are ordered, and undefined is the sentinel for an absent root.
 */
export const equalJsonValues = (
  left: JsonValue | undefined,
  right: JsonValue | undefined,
): boolean => {
  if (left === right) return true;
  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object"
  )
    return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++)
      if (!equalJsonValues(left[index], right[index])) return false;
    return true;
  }
  if (Array.isArray(right)) return false;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys)
    if (
      !Object.prototype.propertyIsEnumerable.call(right, key) ||
      !equalJsonValues(left[key], right[key])
    )
      return false;
  return true;
};

/** Whether a UTF-16 code unit can continue a JSON number or literal token. */
const jsonTokenUnit = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || // 0-9
  (code >= 0x41 && code <= 0x5a) || // A-Z
  (code >= 0x61 && code <= 0x7a) || // a-z
  code === 0x2b || // +
  code === 0x2d || // -
  code === 0x2e; // .

/**
 * How many values `JSON.parse(source)` would allocate (objects, arrays,
 * strings including member names, numbers, booleans and nulls), counted in
 * one scan without building them. Counting stops at `limit + 1`, so a caller
 * can refuse a document whose decoded tree would outgrow its text before
 * parsing it. Ill-formed text returns an approximate count; `JSON.parse`
 * still reports the syntax failure.
 */
export const countJsonValues = (source: string, limit: number): number => {
  let values = 0;
  let inString = false;
  let inToken = false;
  for (let index = 0; index < source.length; index++) {
    const code = source.charCodeAt(index);
    if (inString) {
      if (code === 0x5c) index++;
      else if (code === 0x22) inString = false;
      continue;
    }
    if (jsonTokenUnit(code)) {
      if (inToken) continue;
      inToken = true;
    } else {
      inToken = false;
      if (code === 0x22) inString = true;
      else if (code !== 0x7b && code !== 0x5b) continue;
    }
    values++;
    if (values > limit) return values;
  }
  return values;
};

const immutableValidation = new WeakMap<object, string | undefined>();

/** Options for a single JSON validation traversal. */
interface JsonValidationOptions {
  /** Treat it as absent, as `JSON.stringify` does, instead of rejecting it. */
  readonly omitUndefinedMembers?: boolean;
  /** Shared containers identified by the decoder that owns this input graph. */
  readonly sharedContainers?: WeakSet<object> | undefined;
}

/** Validate JSON meaning and nesting without cloning a trusted immutable value. */
export const jsonValueValidationIssue = (
  root: unknown,
  options: JsonValidationOptions = {},
): string | undefined => {
  const steps = jsonValueValidationSteps(root, options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
};

/** Check a validated value's nesting without queuing whole containers. */
export const jsonValueExceedsDepth = (
  root: JsonValue,
  limit: number,
): boolean => {
  type DepthFrame =
    | {
        readonly kind: "array";
        readonly value: readonly JsonValue[];
        index: number;
      }
    | {
        readonly kind: "object";
        readonly value: Record<string, JsonValue>;
        readonly keys: readonly string[];
        index: number;
      };
  const frames: DepthFrame[] = [];
  let value: JsonValue = root;
  let depth = 0;
  let inspect = true;
  for (;;) {
    if (inspect) {
      if (depth > limit) return true;
      if (Array.isArray(value)) {
        if (value.length > 0) frames.push({ kind: "array", value, index: 0 });
      } else if (isRecord(value)) {
        const keys = Object.keys(value);
        if (keys.length > 0)
          frames.push({ kind: "object", value, keys, index: 0 });
      }
      inspect = false;
      continue;
    }
    const frame = frames[frames.length - 1];
    if (frame === undefined) return false;
    if (frame.kind === "array") {
      if (frame.index >= frame.value.length) {
        frames.pop();
        continue;
      }
      value = frame.value[frame.index++]!;
      depth = frames.length;
      inspect = true;
      continue;
    }
    if (frame.index >= frame.keys.length) {
      frames.pop();
      continue;
    }
    value = frame.value[frame.keys[frame.index++]!]!;
    depth = frames.length;
    inspect = true;
  }
};

/**
 * Validate JSON in bounded steps. A decoder that exclusively owns an input
 * graph can identify shared containers for reuse within this traversal.
 */
export function* jsonValueValidationSteps(
  root: unknown,
  options: JsonValidationOptions = {},
): Generator<void, string | undefined> {
  const immutable =
    typeof root === "object" && root !== null && isImmutableJsonSnapshot(root)
      ? root
      : undefined;
  if (immutable !== undefined && immutableValidation.has(immutable))
    return immutableValidation.get(immutable);
  const finish = (issue: string | undefined): string | undefined => {
    if (immutable !== undefined) immutableValidation.set(immutable, issue);
    return issue;
  };
  type Frame =
    | {
        readonly kind: "array";
        readonly value: unknown[];
        readonly depth: number;
        deepest: number;
        index: number;
      }
    | {
        readonly kind: "object";
        readonly value: Record<string, unknown>;
        readonly depth: number;
        deepest: number;
        readonly keys: readonly string[];
        index: number;
      };
  const pending: Frame[] = [];
  // Only decoder-identified shared containers use cache entries. A null entry
  // is still on the current path; a completed entry stores relative depth so
  // a later reference deeper in the document still has to fit the limit.
  const { sharedContainers } = options;
  const sharedDepths =
    sharedContainers === undefined
      ? undefined
      : new WeakMap<object, number | null>();
  const updateParentDepth = (deepest: number): void => {
    const parent = pending[pending.length - 1];
    if (parent !== undefined && deepest > parent.deepest)
      parent.deepest = deepest;
  };
  const complete = (frame: Frame): void => {
    pending.pop();
    if (sharedContainers?.has(frame.value))
      sharedDepths?.set(frame.value, frame.deepest - frame.depth);
    if (sharedContainers !== undefined) updateParentDepth(frame.deepest);
  };
  const nestingError = `JSON value exceeds maximum nesting depth of ${MAX_JSON_DEPTH}. This release has no runtime override.`;
  let value = root;
  let depth = 0;
  let inspect = true;
  let examined = 0;
  for (;;) {
    if (inspect) {
      if (examined++ === 4096) {
        examined = 0;
        yield;
      }
      if (depth > MAX_JSON_DEPTH) return finish(nestingError);
      if (
        sharedDepths !== undefined &&
        typeof value === "object" &&
        value !== null &&
        sharedContainers?.has(value)
      ) {
        const cachedDepth = sharedDepths.get(value);
        if (cachedDepth === null)
          return finish("JSON values cannot contain circular references");
        if (cachedDepth !== undefined) {
          if (depth + cachedDepth > MAX_JSON_DEPTH) return finish(nestingError);
          updateParentDepth(depth + cachedDepth);
          inspect = false;
          continue;
        }
        sharedDepths.set(value, null);
      }
      if (sharedContainers !== undefined) updateParentDepth(depth);
      if (typeof value === "object" && value !== null && types.isProxy(value))
        return finish("JSON values cannot contain proxies");
      if (
        value === null ||
        typeof value === "string" ||
        typeof value === "boolean"
      ) {
        inspect = false;
      } else if (typeof value === "number") {
        if (!Number.isFinite(value))
          return finish("JSON numbers must be finite");
        inspect = false;
      } else if (Array.isArray(value)) {
        pending.push({
          kind: "array",
          value,
          depth,
          deepest: depth,
          index: 0,
        });
        inspect = false;
      } else if (isRecord(value)) {
        const prototype: unknown = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null)
          return finish("JSON objects require ordinary data properties");
        for (const key of Object.getOwnPropertySymbols(value))
          if (Object.getOwnPropertyDescriptor(value, key)?.enumerable === true)
            return finish("JSON object keys must be strings");
        pending.push({
          kind: "object",
          value,
          depth,
          deepest: depth,
          keys: Object.keys(value),
          index: 0,
        });
        inspect = false;
      } else return finish("Invalid JSON value");
      continue;
    }

    const frame = pending[pending.length - 1];
    if (frame === undefined) return finish(undefined);
    if (frame.kind === "array") {
      if (frame.index >= frame.value.length) {
        complete(frame);
        continue;
      }
      const index = frame.index++;
      const descriptor = Object.getOwnPropertyDescriptor(frame.value, index);
      if (descriptor === undefined || !Object.hasOwn(descriptor, "value"))
        return finish(
          "JSON arrays require dense data properties without accessors",
        );
      value = descriptor.value;
      depth = frame.depth + 1;
      inspect = true;
      continue;
    }

    if (frame.index >= frame.keys.length) {
      complete(frame);
      continue;
    }
    const key = frame.keys[frame.index++]!;
    const descriptor = Object.getOwnPropertyDescriptor(frame.value, key);
    if (descriptor?.enumerable !== true) continue;
    if (!Object.hasOwn(descriptor, "value"))
      return finish("JSON objects cannot contain accessors");
    if (options.omitUndefinedMembers === true && descriptor.value === undefined)
      continue;
    value = descriptor.value;
    depth = frame.depth + 1;
    inspect = true;
  }
}

const copyJsonValue = (
  value: JsonValue,
  borrowImmutable: boolean,
  omitUndefinedMembers = false,
): JsonValue => {
  const immutableCandidate: unknown = value;
  if (borrowImmutable && isImmutableJsonSnapshot(immutableCandidate))
    return value;
  if (Array.isArray(value)) {
    const length = value.length;
    const copy = new Array<JsonValue>(length);
    for (let index = 0; index < length; index += 1)
      copy[index] = copyJsonValue(
        value[index]!,
        borrowImmutable,
        omitUndefinedMembers,
      );
    return copy;
  }
  if (value !== null && typeof value === "object") {
    const copy: Record<string, JsonValue> = {};
    const keys = Object.keys(value);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!;
      const member: JsonValue | undefined = value[key];
      if (member === undefined && omitUndefinedMembers) continue;
      const copied = copyJsonValue(
        member!,
        borrowImmutable,
        omitUndefinedMembers,
      );
      setJsonProperty(copy, key, copied);
    }
    return copy;
  }
  return value;
};

const preserveJsonValue = (value: JsonValue): JsonValue =>
  copyJsonValue(value, true);

const detachJsonValue = (value: JsonValue): JsonValue =>
  copyJsonValue(value, false);

const validatedJsonValue = z
  .unknown()
  .superRefine((value, context) => {
    const issue = jsonValueValidationIssue(value);
    if (issue !== undefined)
      context.addIssue({ code: "custom", message: issue, continue: false });
  })
  .transform((value) => value as JsonValue);
// Keep both stages nonrecursive in public and Standard Schema projections.
validatedJsonValue._zod.toJSONSchema = () => ({});

/** Parse bounded JSON and retain all own data members without prototype setters. */
export const jsonValueSchema = z
  .unknown()
  .nonoptional()
  .pipe(validatedJsonValue)
  .transform(preserveJsonValue);
jsonValueSchema._zod.toJSONSchema = () => ({});

/**
 * Parse a value as `JSON.stringify` writes it: object members whose value is
 * `undefined` are omitted, and everything else must be bounded JSON. Typed
 * producer records may spell an absent optional member as `undefined`.
 */
export const serializedJsonValueSchema = z
  .unknown()
  .nonoptional()
  .superRefine((value, context) => {
    const issue = jsonValueValidationIssue(value, {
      omitUndefinedMembers: true,
    });
    if (issue !== undefined)
      context.addIssue({ code: "custom", message: issue, continue: false });
  })
  .transform((value) => copyJsonValue(value as JsonValue, true, true));
serializedJsonValueSchema._zod.toJSONSchema = () => ({});

/** Parse bounded JSON into detached mutable copies, cloning sealed subtrees. */
export const detachedJsonValueSchema = z
  .unknown()
  .nonoptional()
  .pipe(validatedJsonValue)
  .transform(detachJsonValue);
detachedJsonValueSchema._zod.toJSONSchema = () => ({});

/** Validate JSON that the current boundary exclusively owns, without a second full-tree copy. */
export const ownedJsonValueSchema = z
  .unknown()
  .nonoptional()
  .pipe(validatedJsonValue);
ownedJsonValueSchema._zod.toJSONSchema = () => ({});

const objectValidation = z.custom<Record<string, JsonValue>>(
  isRecord,
  "Expected JSON object",
);
const objectProjection = () => ({ type: "object", additionalProperties: {} });
objectValidation._zod.toJSONSchema = objectProjection;

/** JSON object boundary for caller-visible parameter maps. */
export const jsonObjectSchema = jsonValueSchema.pipe(objectValidation);
jsonObjectSchema._zod.toJSONSchema = objectProjection;

/** Detached JSON object boundary for mutable caller exports. */
export const detachedJsonObjectSchema =
  detachedJsonValueSchema.pipe(objectValidation);
detachedJsonObjectSchema._zod.toJSONSchema = objectProjection;

/** Validate an exclusively owned JSON object while retaining its existing tree. */
export const ownedJsonObjectSchema =
  ownedJsonValueSchema.pipe(objectValidation);
ownedJsonObjectSchema._zod.toJSONSchema = objectProjection;
