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
  option: z.ZodType,
): readonly string[] | undefined => {
  const type = option instanceof z.ZodArray ? option.element : option;
  return type instanceof z.ZodEnum
    ? type.options.map((value) => String(value))
    : undefined;
};

export const isCountOption = (field: z.ZodType): boolean =>
  field.meta()?.count === true;
