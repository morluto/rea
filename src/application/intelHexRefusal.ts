import { BinaryTargetError } from "../domain/configurationErrors.js";
import type { IntelHexReadFailure } from "../domain/firmware/intelHexProgramReader.js";
import type { IntelHexProgramRefusal } from "../domain/firmware/intelHexProgram.js";

const explanation = (failure: IntelHexProgramRefusal): string => {
  switch (failure.kind) {
    case "incomplete":
      return "the selected program requires a complete Intel HEX file with an EOF record";
    case "unsupported-addressing":
      return "Intel HEX program selection requires linear or unextended data addresses";
    case "invalid-table":
      return `vector_table_address must be a ${String(failure.alignment)}-byte-aligned 32-bit address`;
    case "missing-table":
      return "vector_table_address must identify eight contiguous initialized bytes for InitialSP and Reset";
    case "even-reset":
      return "the selected Reset word has its Thumb bit clear";
    case "erased-reset":
      return "the selected Reset word is erased";
    case "reset-in-table":
      return "the first Reset instruction overlaps the vector table prefix";
    case "missing-reset":
      return "the selected Reset address does not have a complete first instruction in the decoded data";
    case "conflicting-start-segment":
    case "conflicting-start":
      return "the declared start address disagrees with the selected Reset vector";
  }
};

export const intelHexReadError = (
  path: string,
  failure: IntelHexReadFailure,
): BinaryTargetError => {
  if (failure.kind === "decode")
    return new BinaryTargetError(path, failure.cause.message, {
      constraint: "file_format_rejected",
      diagnostics: { format: "intel-hex", failure: failure.cause.kind },
    });
  const cause = failure.cause;
  return new BinaryTargetError(path, explanation(cause), {
    ...(cause.kind === "incomplete" || cause.kind === "unsupported-addressing"
      ? { constraint: "file_format_rejected" as const }
      : {
          constraint: "load_selection_rejected" as const,
          field: "vector_table_address" as const,
        }),
    diagnostics: { format: "intel-hex", ...cause },
    remediationAction:
      "Inspect the original Intel HEX file without a format hint. Check completeness, record addresses, the selected profile and the vector table for this program before reopening it.",
  });
};
