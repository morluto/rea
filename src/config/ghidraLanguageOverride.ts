import { z } from "zod";

export interface GhidraLanguageOverride {
  readonly languageId: string;
  readonly compilerSpecId?: string;
}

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
