import { z } from "zod";

export const MAX_GHIDRA_DISABLED_ANALYZER_NAMES = 32;
export const MAX_GHIDRA_DISABLED_ANALYZER_NAME_LENGTH = 120;

const ghidraAnalyzerNamePattern = /^[A-Za-z0-9][A-Za-z0-9 ._()-]*$/u;

export const ghidraDisabledAnalyzersSchema = z
  .string()
  .transform((value) =>
    value
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name.length > 0),
  )
  .refine(
    (names) => names.length <= MAX_GHIDRA_DISABLED_ANALYZER_NAMES,
    `must list at most ${MAX_GHIDRA_DISABLED_ANALYZER_NAMES} analyzer names`,
  )
  .refine(
    (names) =>
      names.every(
        (name) => name.length <= MAX_GHIDRA_DISABLED_ANALYZER_NAME_LENGTH,
      ),
    `must keep every analyzer name at most ${MAX_GHIDRA_DISABLED_ANALYZER_NAME_LENGTH} characters`,
  )
  .refine(
    (names) => names.every((name) => ghidraAnalyzerNamePattern.test(name)),
    "must be Ghidra analyzer names starting with a letter or digit and containing only letters, digits, spaces, periods, underscores, hyphens, and parentheses",
  )
  .transform((names) => (names.length === 0 ? undefined : names));
