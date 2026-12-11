import { z } from "zod";
import { countValues } from "../valueCounts.js";
import { compareAsciiStrings } from "../canonicalOrdering.js";

/** Counts in canonical key order; a null origin sorts first. */
export const sortedCountEntries = <Key extends string | null>(
  counts: ReadonlyMap<Key, number>,
): [Key, number][] =>
  [...counts].sort(([left], [right]) => {
    if (left === null) return right === null ? 0 : -1;
    if (right === null) return 1;
    return compareAsciiStrings(left, right);
  });

/** Named counts in first-observed order. */
export const namedCounts = <Name>(names: Iterable<Name>) =>
  Array.from(countValues(names), ([name, count]) => ({ name, count }));

/** Reuse the report's count schema so published references stay shared. */
export const namedCountRowsSchema = <Name extends z.ZodType>(
  name: Name,
  count: z.ZodNumber,
) => z.array(z.strictObject({ name, count }));
