import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { BinaryTargetError } from "../domain/configurationErrors.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import {
  HEX_RECORD_MAX_FILE_BYTES,
  HEX_RECORD_MAX_RUNS,
} from "../domain/firmware/hexRecords.js";
import type { IntelHexReadFailure } from "../domain/firmware/intelHexProgramReader.js";
import type { IntelHexProgramRefusal } from "../domain/firmware/intelHexProgram.js";
import type { RegionDecodeFailure } from "../domain/firmware/regionDecoder.js";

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

const READER_ALLOWANCES = {
  "file-size": {
    name: "The Intel HEX reader's file size limit",
    kind: "input",
    limit: HEX_RECORD_MAX_FILE_BYTES,
    unit: "bytes",
  },
  capacity: {
    name: "The Intel HEX reader's limit on separate record runs",
    kind: "input",
    limit: HEX_RECORD_MAX_RUNS,
    unit: "record_runs",
  },
} as const;

const decodeError = (
  path: string,
  failure: RegionDecodeFailure,
): BinaryTargetError | AnalysisResourceConstraintError => {
  if (failure.kind !== "limit")
    return new BinaryTargetError(path, failure.message, {
      constraint: "file_format_rejected",
      diagnostics: { format: "intel-hex", failure: failure.kind },
    });
  const boundary = failure.boundary === "capacity" ? "capacity" : "file-size";
  const { name, kind, ...allowance } = READER_ALLOWANCES[boundary];
  return new AnalysisResourceConstraintError(
    "open_binary",
    boundary,
    failure.message,
    { boundary, input_path: path },
    fixedAllowanceOptions(name, kind, allowance),
  );
};

export const intelHexReadError = (
  path: string,
  failure: IntelHexReadFailure,
): BinaryTargetError | AnalysisResourceConstraintError => {
  if (failure.kind === "decode") return decodeError(path, failure.cause);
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
