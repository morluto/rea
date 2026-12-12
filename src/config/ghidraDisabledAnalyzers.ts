import { z } from "zod";

export const MAX_GHIDRA_DISABLED_ANALYZER_NAMES = 32;
export const MAX_GHIDRA_DISABLED_ANALYZER_NAME_LENGTH = 120;

// Names are comma-separated in the setting, so a name cannot contain a comma.
// GhidraLauncher writes the validated names one per line to
// `disabled-analyzers.txt` and passes only that path to Ghidra, because
// Ghidra's Windows `support\launch.bat` expands each argument unquoted inside
// `IF (...)` blocks, where a `)` from a name such as `Windows x86 Thread
// Environment Block (TEB) Analyzer` would end the block. Other characters, and
// a first character other than an ASCII letter or digit, stay rejected until a
// registered analyzer name needs them; names no longer reach a command line,
// so admitting more needs no launcher change.
const ghidraAnalyzerNamePattern = /^[A-Za-z0-9][A-Za-z0-9 ._()-]*$/u;

/**
 * Parse `REA_GHIDRA_DISABLED_ANALYZERS` into the Ghidra auto-analyzer names to
 * disable before default auto-analysis, such as
 * `Objective-C Message Analyzer`. Empty and blank entries are dropped; a list
 * without names selects no override.
 */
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
