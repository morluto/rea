import { z } from "zod";

const MAX_DEX_ARRAY_DIMENSIONS = 255;

const leadingArrayDimensions = (value: string, start = 0): number => {
  let dimensions = 0;
  while (value[start + dimensions] === "[") dimensions++;
  return dimensions;
};

const descriptorDimensionsWithinDexLimit = (value: string): boolean => {
  let index = 1;
  const readType = (allowVoid: boolean): boolean => {
    if (index >= value.length) return false;
    const dimensions = leadingArrayDimensions(value, index);
    if (dimensions > MAX_DEX_ARRAY_DIMENSIONS) return false;
    index += dimensions;
    if (value[index] === "L") {
      const end = value.indexOf(";", index);
      if (end < 0) return false;
      index = end + 1;
      return true;
    }
    if (allowVoid && value[index] === "V") {
      index++;
      return dimensions === 0;
    }
    index++;
    return true;
  };
  while (index < value.length && value[index] !== ")")
    if (!readType(false)) return false;
  index++;
  return readType(true) && index === value.length;
};

/**
 * The advertised pattern uses an unbounded repeat because grammar-constrained
 * providers reject large counted repeats; the refine keeps the DEX limit.
 * Hex parentheses keep v-mode portability.
 */
export const dexTypeSchema = z
  .string()
  .regex(/^\[*(?:[ZBSCIJFD]|L[^;\x28\x29]+;)$/u)
  .refine(
    (value) => leadingArrayDimensions(value) <= MAX_DEX_ARRAY_DIMENSIONS,
    "DEX arrays have at most 255 dimensions",
  );

/** A DEX prototype; hex parentheses also keep the advertised class valid in v mode. */
export const dexDescriptorSchema = z
  .string()
  .regex(
    /^\((?:\[*(?:[ZBSCIJFD]|L[^;\x28\x29]+;))*\)(?:V|\[*(?:[ZBSCIJFD]|L[^;\x28\x29]+;))$/u,
  )
  .refine(
    descriptorDimensionsWithinDexLimit,
    "DEX arrays have at most 255 dimensions",
  );
