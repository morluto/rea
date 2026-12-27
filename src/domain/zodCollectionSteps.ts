import { z } from "zod";
import { firstNonIncreasingIndex } from "./canonicalOrdering.js";

export const addSortedUniqueIssue = (
  values: readonly string[],
  path: readonly PropertyKey[],
  label: string,
  context: {
    readonly addIssue: (issue: {
      code: "custom";
      path: PropertyKey[];
      message: string;
    }) => void;
  },
  orderingSuffix = " by Unicode code point",
): void => {
  const index = firstNonIncreasingIndex(values);
  if (index !== undefined)
    context.addIssue({
      code: "custom",
      path: [...path, index],
      message: `${label} must be sorted and unique${orderingSuffix}`,
    });
};

export const arrayContainerSchema = (
  array: z.ZodArray<z.ZodType>,
): z.ZodType<unknown[]> => array.clone({ ...array.def, element: z.unknown() });

export type SafeParseOutcome<Value> =
  | { readonly success: true; readonly data: Value }
  | { readonly success: false; readonly error: z.ZodError };

export type SafeParseSteps<Value> = (
  value: unknown,
) => Generator<void, SafeParseOutcome<Value>>;

const ELEMENTS_PER_STEP = 64;

type IssuePath = readonly PropertyKey[];
type Issues = z.core.$ZodIssue[];
type CheckRow = (
  value: unknown,
  path: IssuePath,
) => void | Generator<void, void>;

export const checkValueAtPath = <Value>(
  schema: z.ZodType<Value>,
  value: unknown,
  path: IssuePath,
  issues: Issues,
): Value | undefined => {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues)
    issues.push({ ...issue, path: [...path, ...issue.path] });
  return undefined;
};

export const createCollectionCheckpoint = (): (() => boolean) => {
  let visited = 0;
  return () => {
    const count = visited++;
    return count > 0 && count % ELEMENTS_PER_STEP === 0;
  };
};

export function* checkRowsSteps(
  schema: z.ZodArray<z.ZodType>,
  value: unknown,
  path: IssuePath,
  issues: Issues,
  checkRow?: CheckRow,
  checkpoint = createCollectionCheckpoint(),
): Generator<void, number> {
  if (!Array.isArray(value)) {
    checkValueAtPath(schema, value, path, issues);
    return 0;
  }
  let index = 0;
  for (const row of value) {
    if (checkpoint()) yield;
    const rowPath = [...path, index++];
    if (checkRow === undefined)
      checkValueAtPath(schema.element, row, rowPath, issues);
    else {
      const steps = checkRow(row, rowPath);
      if (steps !== undefined) yield* steps;
    }
  }
  return index;
}

export function* parseElementSteps<Value>(
  element: z.ZodType<Value> | SafeParseSteps<Value>,
  values: readonly unknown[],
  path: readonly PropertyKey[],
  issues: z.core.$ZodIssue[],
  isPrevalidated?: (value: unknown) => value is Value,
  yieldBeforeFirst = true,
): Generator<void, Value[]> {
  const parsed: Value[] = [];
  for (const [index, value] of values.entries()) {
    if ((yieldBeforeFirst || index > 0) && index % ELEMENTS_PER_STEP === 0)
      yield;
    if (isPrevalidated?.(value) === true) {
      parsed.push(value);
      continue;
    }
    const result =
      typeof element === "function"
        ? yield* element(value)
        : element.safeParse(value);
    if (result.success) parsed.push(result.data);
    else {
      for (const issue of result.error.issues)
        issues.push({
          ...issue,
          path: [...path, index, ...issue.path],
        });
    }
  }
  return parsed;
}
