import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectKernelSymbolsInputSchema,
  kernelSymbolsSchema,
  type InspectKernelSymbolsInput,
  type KernelSymbols,
} from "../../domain/native/kernelSymbols.js";
import type { Result } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { KernelSymbolsPort } from "../../ports/binaryDiagnostics/KernelSymbolsPort.js";
import * as inspection from "../ArtifactInspectionExecution.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { BinaryDiagnosticService } from "./BinaryDiagnosticService.js";

const OPERATION = "inspect_kernel_symbols";

export class KernelSymbolsService extends BinaryDiagnosticService<KernelSymbolsPort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectKernelSymbolsInputSchema,
        outputSchema: kernelSymbolsSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "Kernel symbols provider returned malformed output or changed artifact identity.",
        validateReport: inspection.reportAtPath(validReport),
        buildEvidence: (report, identity, parameters) =>
          observedFileEvidence(report, identity, OPERATION, parameters),
      },
      rawInput,
      options,
    );
  }
}

const validReport = (
  report: KernelSymbols,
  input: InspectKernelSymbolsInput,
): boolean => {
  const { page, symbols, coverage, tables, status } = report;
  const end = input.offset + symbols.length;
  return (
    (status === "located") === (tables !== null && report.layout !== null) &&
    page.offset === input.offset &&
    page.limit === input.limit &&
    page.returned === symbols.length &&
    page.total === coverage.symbols.total &&
    (tables === null || tables.num_syms.value === page.total) &&
    symbols.length ===
      Math.min(input.limit, Math.max(0, page.total - input.offset)) &&
    symbols.every((row, at) => row.index === input.offset + at) &&
    page.next_offset === (end < page.total ? end : null)
  );
};
