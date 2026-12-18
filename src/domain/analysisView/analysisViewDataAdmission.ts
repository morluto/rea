import { isProxy } from "node:util/types";

import { AnalysisInputError } from "../analysisErrorCore.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { MAX_JSON_DEPTH } from "../jsonValue.js";
import { err, ok, type Result } from "../result.js";

const MEMBER_BYTES = 256;
const CONTAINER_BYTES = 512;
const textBytes = (length: number): number => 32 + length * 14;

export const admitAnalysisViewData = (
  value: unknown,
  inline: boolean,
  reserve?: (bytes: number) => Result<void, AnalysisError>,
): Result<void, AnalysisError> => {
  const ancestors = new Set<object>();
  const path: (string | number)[] = inline
    ? ["source", "evidence"]
    : ["source"];
  let failure: Result<never, AnalysisError> | undefined;
  const invalid = (): false => {
    failure = err(
      new AnalysisInputError("inspect_analysis_view", undefined, [
        {
          path: [...path],
          reason: "invalid_value",
          message:
            "Parent data must contain bounded ordinary JSON data without cycles or accessors.",
        },
      ]),
    );
    return false;
  };
  const visit = (item: unknown, depth: number): boolean => {
    if (isProxy(item) || typeof item === "function") return invalid();
    if (
      depth > MAX_JSON_DEPTH + (inline ? 4 : 3) ||
      (typeof item === "object" && item !== null && ancestors.has(item))
    )
      return invalid();
    const member = reserve?.(
      MEMBER_BYTES +
        (inline && typeof item === "string" ? textBytes(item.length) : 0) +
        (typeof item === "object" && item !== null ? CONTAINER_BYTES : 0),
    );
    if (member !== undefined && !member.ok) {
      failure = member;
      return false;
    }
    if (typeof item !== "object" || item === null) return true;
    ancestors.add(item);
    let admitted = true;
    if (Array.isArray(item)) {
      if (
        Object.getPrototypeOf(item) !== Array.prototype ||
        Object.hasOwn(item, Symbol.iterator) ||
        Object.hasOwn(item, "map") ||
        Object.hasOwn(item, "constructor")
      )
        admitted = invalid();
      else
        for (let index = 0; index < item.length; index += 1) {
          path.push(index);
          const descriptor = Object.getOwnPropertyDescriptor(item, index);
          admitted =
            descriptor === undefined || !Object.hasOwn(descriptor, "value")
              ? invalid()
              : visit(descriptor.value, depth + 1);
          path.pop();
          if (!admitted) break;
        }
    } else {
      const prototype: unknown = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null)
        admitted = invalid();
      else
        for (const key of Object.getOwnPropertyNames(item)) {
          if (inline) {
            const keyAdmission = reserve?.(textBytes(key.length));
            if (keyAdmission !== undefined && !keyAdmission.ok) {
              failure = keyAdmission;
              admitted = false;
              break;
            }
          }
          path.push(key);
          const descriptor = Object.getOwnPropertyDescriptor(item, key);
          admitted =
            descriptor === undefined || !Object.hasOwn(descriptor, "value")
              ? invalid()
              : visit(descriptor.value, depth + 1);
          path.pop();
          if (!admitted) break;
        }
    }
    ancestors.delete(item);
    return admitted;
  };
  return visit(value, 0) ? ok(undefined) : failure!;
};
