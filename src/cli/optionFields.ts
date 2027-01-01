import { z } from "zod";

export const hasOptionPath = (
  data: unknown,
  path: readonly PropertyKey[],
): boolean => {
  let current = data;
  for (const part of path) {
    if (typeof current !== "object" || current === null) return false;
    if (!Object.hasOwn(current, part)) return false;
    current = (current as Record<PropertyKey, unknown>)[part];
  }
  return true;
};

export const optionFlagName = (key: string): string =>
  key === "evidence_output"
    ? key
    : key
        .replaceAll("_", "-")
        .replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);

export const optionKeysByFlag = (
  keys: readonly string[],
): ReadonlyMap<string, string> => {
  const flags = new Map(keys.map((key) => [optionFlagName(key), key]));
  for (const key of keys)
    if (key.includes("_") && !flags.has(key)) flags.set(key, key);
  return flags;
};

export const declaredOptionType = (field: z.ZodType): z.ZodType => {
  let current = field;
  for (
    let inner: unknown = Reflect.get(current.def, "innerType");
    inner instanceof z.ZodType;
    inner = Reflect.get(current.def, "innerType")
  )
    current = inner;
  return current;
};

export const optionEnumValues = (
  option: z.core.$ZodType,
  purpose: "help" | "completion",
): readonly string[] | undefined => {
  if (purpose === "completion" && option instanceof z.ZodPreprocess)
    return optionEnumValues(option.out, purpose);
  if (option instanceof z.ZodPipe) return optionEnumValues(option.in, purpose);
  if (option instanceof z.ZodArray)
    return optionEnumValues(option.element, purpose);
  if (option instanceof z.ZodEnum)
    return option.options.map((value) => String(value));
  if (option instanceof z.ZodLiteral)
    return [...option.values].map((value) => String(value));
  if (option instanceof z.ZodUnion) {
    const values: string[] = [];
    for (const branch of option.options) {
      const branchValues = optionEnumValues(branch, purpose);
      if (branchValues === undefined) return undefined;
      values.push(...branchValues);
    }
    return [...new Set(values)];
  }
  return undefined;
};

export const isCountOption = (field: z.ZodType): boolean =>
  field.meta()?.count === true;
