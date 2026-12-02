import { z } from "zod";

/**
 * How a command's option schema field is spelled and typed on the command
 * line. Keys are camelCase or snake_case; each is spelled `--kebab-case`.
 * `evidence_output` stays snake_case because the guides spell that flag
 * with an underscore. Help, completion and argument parsing read fields
 * through these helpers so the spelling and the unwrapped type have one owner.
 */

/** The `--flag` spelling of an option key, without the dashes. */
export const optionFlagName = (key: string): string =>
  key === "evidence_output"
    ? key
    : key
        .replaceAll("_", "-")
        .replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);

/**
 * Spellings the parser and completion accept. Help shows the first one.
 * A snake_case key also keeps its underscore spelling.
 */
export const acceptedOptionSpellings = (key: string): readonly string[] => {
  const documented = optionFlagName(key);
  return key.includes("_") && documented !== key
    ? [documented, key]
    : [documented];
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
