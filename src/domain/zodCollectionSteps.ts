import { z } from "zod";
import { firstNonIncreasingIndex } from "./canonicalOrdering.js";

/** Report the first duplicate or out-of-order item at its array index. */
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

/**
 * An array schema's own constraints, such as a minimum length, without its
 * element schema. Pair it with {@link parseElementSteps} to validate a large
 * collection in cooperative steps.
 */
export const arrayContainerSchema = (
  array: z.ZodArray<z.ZodType>,
): z.ZodType<unknown[]> => array.clone({ ...array.def, element: z.unknown() });

/** Elements validated between yields, in the issues and paths a whole-array parse reports. */
export function* parseElementSteps<Element extends z.ZodType>(
  element: Element,
  values: readonly unknown[],
  path: readonly PropertyKey[],
  issues: z.core.$ZodIssue[],
  isPrevalidated?: (value: unknown) => value is z.output<Element>,
): Generator<void, z.output<Element>[]> {
  const parsed: z.output<Element>[] = [];
  for (const [index, value] of values.entries()) {
    if (index % 64 === 0) yield;
    if (isPrevalidated?.(value) === true) {
      parsed.push(value);
      continue;
    }
    const result = element.safeParse(value);
    if (result.success) parsed.push(result.data);
    else
      issues.push(
        ...result.error.issues.map((issue) => ({
          ...issue,
          path: [...path, index, ...issue.path],
        })),
      );
  }
  return parsed;
}
