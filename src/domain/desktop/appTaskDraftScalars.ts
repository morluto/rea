import { isRecord } from "../../kernel/isRecord.js";
import { equalJsonValues, type JsonValue } from "../jsonValue.js";
import type { DesktopTaskCheckInput } from "./appTask.js";
import { numberOf } from "./appTaskChecks.js";

export const DECIMAL_TOLERANCE = 0.001;

export const decimalOf = (value: JsonValue | undefined): number | undefined => {
  if (typeof value !== "string" || !/^-?\d+\.\d+$/u.test(value))
    return undefined;
  const number = Number(value);
  const spacingBound = Math.abs(number) * Number.EPSILON;
  return spacingBound <= DECIMAL_TOLERANCE ? number : undefined;
};

const nearBaseline = (number: number, before: JsonValue | undefined) => {
  const old = before === undefined ? undefined : numberOf(before);
  return old !== undefined && Math.abs(old - number) <= DECIMAL_TOLERANCE;
};

export const passesOn = (
  check: DesktopTaskCheckInput,
  value: JsonValue | undefined,
): boolean => {
  if (check.kind !== "value_equals" || value === undefined) return false;
  const number = numberOf(value);
  return check.tolerance !== undefined && typeof check.value === "number"
    ? number !== undefined && Math.abs(number - check.value) <= check.tolerance
    : equalJsonValues(value, check.value);
};

export const isObjectReset = (
  before: JsonValue | undefined,
  after: JsonValue,
): boolean =>
  isRecord(after) &&
  Object.keys(after).length === 0 &&
  isRecord(before) &&
  Object.keys(before).length > 0;

export const valueEqualsCheck = (
  file: string,
  pointer: string,
  value: JsonValue,
  before?: JsonValue,
): DesktopTaskCheckInput => {
  const number = decimalOf(value);
  return number === undefined || nearBaseline(number, before)
    ? { kind: "value_equals", file, pointer, value }
    : {
        kind: "value_equals",
        file,
        pointer,
        value: number,
        tolerance: DECIMAL_TOLERANCE,
      };
};
