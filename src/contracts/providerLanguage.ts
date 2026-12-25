import { z } from "zod";

import {
  providerLanguageProviderSchema,
  type ProviderLanguageSelection,
} from "../domain/providerLanguage.js";

export const ghidraLanguageIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_.+-]+(?:\/[A-Za-z0-9_.+-]+)*:(?:LE|BE|LEBE):[1-9]\d*:[A-Za-z0-9_.+-](?:[A-Za-z0-9_.+ -]*[A-Za-z0-9_.+-])?$/u,
    "must be a Ghidra language ID such as x86:LE:32:default",
  );

export const ghidraCompilerSpecIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_.+-]+$/u,
    "must be a Ghidra compiler-spec ID such as default or borlandcpp",
  );

export const providerLanguageInputSchema = z.strictObject({
  provider: providerLanguageProviderSchema.describe(
    "Provider whose language catalog defines the language.",
  ),
  language_id: ghidraLanguageIdSchema.describe(
    "Ghidra language ID from an .ldefs file of the installation, such as SuperH4:LE:32:default.",
  ),
  compiler_spec_id: ghidraCompilerSpecIdSchema.describe(
    "Compiler spec ID that the language's .ldefs entry declares, such as default.",
  ),
});
export type ProviderLanguageInput = z.infer<typeof providerLanguageInputSchema>;

export const providerLanguageSelection = (
  input: ProviderLanguageInput,
): ProviderLanguageSelection => ({
  provider: input.provider,
  languageId: input.language_id,
  compilerSpecId: input.compiler_spec_id,
});
