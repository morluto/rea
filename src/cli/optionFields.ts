import { z } from "zod";

/**
 * How a command's option schema field is spelled and typed on the command
 * line. Option keys are camelCase; each is spelled `--kebab-case`. A
 * snake_case key keeps its snake_case flag and also accepts the kebab-case
 * spelling. Help, completion and argument parsing read fields through these
 * helpers so the spelling and the unwrapped type have one owner.
 */

/** The documented `--flag` spelling of an option key, without the dashes. */
export const optionFlagName = (key: string): string =>
  key.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);

/** Every `--flag` spelling argv accepts for an option key, documented first. */
export const optionFlagNames = (key: string): readonly string[] => {
  const documented = optionFlagName(key);
  const kebab = documented.replaceAll("_", "-");
  return kebab === documented ? [documented] : [documented, kebab];
};

/** Accepted `--flag` spellings by option key; documented spellings win ties. */
export const optionFlagKeys = (
  keys: Iterable<string>,
): ReadonlyMap<string, string> => {
  const list = [...keys];
  const keyOf = new Map(list.map((key) => [optionFlagName(key), key]));
  for (const key of list)
    for (const name of optionFlagNames(key))
      if (!keyOf.has(name)) keyOf.set(name, key);
  return keyOf;
};

/** The declared type below optional, default, nullable and similar wrappers. */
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

/** A count option (`.meta({ count: true })`) adds one per occurrence. */
export const isCountOption = (field: z.ZodType): boolean =>
  field.meta()?.count === true;
