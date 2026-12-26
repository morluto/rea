import { BinaryDiagnosticService } from "./BinaryDiagnosticService.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { MachoUnwindRangesPort } from "../../ports/binaryDiagnostics/MachoUnwindRangesPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectMachoUnwindRangesInputSchema,
  machoUnwindRangesHasIssues,
  machoUnwindRangesSchema,
  type InspectMachoUnwindRangesInput,
  type MachoUnwindRanges,
} from "../../domain/native/machoUnwindRanges.js";
import { metadataReportSubjectFacts } from "../../domain/apple/machoTargetSelection.js";
import { artifactRangeLocation } from "./artifactRange.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import type { Result } from "../../domain/result.js";
import * as inspection from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_macho_unwind_ranges";

export class MachoUnwindRangesService extends BinaryDiagnosticService<MachoUnwindRangesPort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectMachoUnwindRangesInputSchema,
        outputSchema: machoUnwindRangesSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "Mach-O unwind-range provider returned malformed output or changed artifact identity.",
        validateReport: inspection.reportAtPath(validReport),
        buildEvidence: (value, identity, parameters) => {
          const { file_offset: offset, size: bytes } = value.unwind_info;
          return observedFileEvidence(
            value,
            identity,
            OPERATION,
            parameters,
            offset === null || bytes === null
              ? []
              : [artifactRangeLocation({ offset, bytes })],
            metadataReportSubjectFacts(value),
          );
        },
      },
      rawInput,
      options,
    );
  }
}

const selectedTotal = (
  { coverage, unwind_info: section, page }: MachoUnwindRanges,
  kind: InspectMachoUnwindRangesInput["kind"],
): number => {
  switch (kind) {
    case "functions":
      return coverage.total_functions;
    case "dwarf":
      return coverage.dwarf_functions;
    case "lsda":
      return coverage.lsda_functions;
    case "issues":
      return coverage.functions_with_issues;
    case "pages":
      return section.index?.count ?? page.total;
  }
};

const validPage = (
  report: MachoUnwindRanges,
  input: InspectMachoUnwindRangesInput,
): boolean => {
  const { page, functions, pages } = report;
  const rows = input.kind === "pages" ? pages : functions;
  const others = input.kind === "pages" ? functions : pages;
  return !(
    page.kind !== input.kind ||
    page.offset !== input.offset ||
    page.limit !== input.limit ||
    page.returned !== rows.length ||
    others.length !== 0 ||
    page.total !== selectedTotal(report, input.kind) ||
    rows.length !==
      Math.min(input.limit, Math.max(0, page.total - input.offset)) ||
    page.next_offset !==
      (input.offset + rows.length < page.total
        ? input.offset + rows.length
        : null)
  );
};

const validReport = (
  report: MachoUnwindRanges,
  input: InspectMachoUnwindRangesInput,
): boolean => {
  const { coverage, page, functions, pages, unwind_info: section } = report;
  if (!validPage(report, input)) return false;
  const undecoded =
    section.status === "unsupported_architecture" ||
    section.status === "no_file_bytes";
  if (
    (coverage.status === "partial") !==
    (undecoded || machoUnwindRangesHasIssues(coverage))
  )
    return false;
  if (section.status !== "present")
    return (
      section.version === null &&
      section.index === null &&
      page.total === 0 &&
      coverage.total_functions === 0 &&
      coverage.total_pages === 0 &&
      coverage.total_lsda_entries === 0
    );
  return (
    section.index?.count === coverage.total_pages + 1 &&
    functions.every(
      (entry) =>
        entry.index < coverage.total_functions &&
        entry.page_index < coverage.total_pages &&
        (entry.encoding === null) === (entry.mode === null) &&
        (entry.mode === "dwarf") === (entry.dwarf_fde_offset !== null),
    ) &&
    pages.every(
      (entry, at) =>
        entry.index === input.offset + at &&
        (entry.kind === "sentinel") === (entry.index === coverage.total_pages),
    )
  );
};
