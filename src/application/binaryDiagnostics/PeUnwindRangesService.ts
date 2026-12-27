import { BinaryDiagnosticService } from "./BinaryDiagnosticService.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { PeUnwindRangesPort } from "../../ports/binaryDiagnostics/PeUnwindRangesPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectPeUnwindRangesInputSchema,
  peUnwindRangesSchema,
  type InspectPeUnwindRangesInput,
  type PeUnwindRanges,
} from "../../domain/native/peUnwindRanges.js";
import { artifactRangeLocation } from "./artifactRange.js";
import { observedPeEvidence } from "./observedPeEvidence.js";
import type { Result } from "../../domain/result.js";
import * as inspection from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_pe_unwind_ranges";

export class PeUnwindRangesService extends BinaryDiagnosticService<PeUnwindRangesPort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectPeUnwindRangesInputSchema,
        outputSchema: peUnwindRangesSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "PE exception-directory provider returned malformed output or changed artifact identity.",
        validateReport: inspection.reportAtPath(validReport),
        buildEvidence: (value, identity, parameters) => {
          const { file_offset: offset, size: bytes } =
            value.exception_directory;
          return observedPeEvidence(
            value,
            identity,
            OPERATION,
            parameters,
            offset === null || bytes === null
              ? []
              : [artifactRangeLocation({ offset, bytes })],
          );
        },
      },
      rawInput,
      options,
    );
  }
}

const validReport = (
  report: PeUnwindRanges,
  input: InspectPeUnwindRangesInput,
): boolean => {
  const { coverage, page, entries } = report;
  if (
    coverage.primary_entries +
      coverage.chained_entries +
      coverage.unknown_entries !==
      coverage.total_entries ||
    coverage.entries_with_issues > coverage.total_entries ||
    page.kind !== input.kind ||
    page.offset !== input.offset ||
    page.limit !== input.limit ||
    page.returned !== entries.length ||
    page.total > coverage.total_entries ||
    entries.length !==
      Math.min(input.limit, Math.max(0, page.total - input.offset)) ||
    page.next_offset !==
      (input.offset + entries.length < page.total
        ? input.offset + entries.length
        : null)
  )
    return false;
  const directory = report.exception_directory.status;
  if (directory !== "present")
    return (
      coverage.total_entries === 0 &&
      coverage.trailing_bytes === 0 &&
      entries.length === 0 &&
      (coverage.status === "complete") === (directory === "absent")
    );
  const undefinedFlagLimitation = report.limitations.some((limitation) =>
    limitation.includes("x64 UNWIND_INFO header"),
  );
  if (
    (coverage.status === "complete") !==
    (coverage.unknown_entries === 0 &&
      coverage.trailing_bytes === 0 &&
      !undefinedFlagLimitation)
  )
    return false;
  return entries.every(
    (entry) =>
      entry.index < coverage.total_entries &&
      (entry.kind === "chained" && entry.arm64 === undefined) ===
        (entry.parent !== null) &&
      (entry.kind !== "primary" || entry.primary_index === entry.index) &&
      (entry.parent?.index ?? 0) < coverage.total_entries,
  );
};
