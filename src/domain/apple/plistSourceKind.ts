import { asRecord } from "../../kernel/isRecord.js";
import type { JsonValue } from "../jsonValue.js";

/** Projected objects that wrap plist scalars rather than source dictionaries. */
export type PlistWrappedScalars = WeakSet<object>;

export const createPlistWrappedScalars = (): PlistWrappedScalars =>
  new WeakSet<object>();

export const markPlistWrappedScalar = <T extends object>(
  wrappedScalars: PlistWrappedScalars,
  wrapper: T,
): T => {
  wrappedScalars.add(wrapper);
  return wrapper;
};

/** A source dictionary in the finished projected value, excluding scalar wrappers. */
export const plistDictionary = (
  value: unknown,
  wrappedScalars?: PlistWrappedScalars,
): Record<string, JsonValue> | undefined => {
  const record = asRecord(value);
  return record === undefined || wrappedScalars?.has(record) === true
    ? undefined
    : (record as Record<string, JsonValue>);
};
