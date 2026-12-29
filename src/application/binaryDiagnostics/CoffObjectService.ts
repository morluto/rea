import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  coffObjectSchema,
  inspectCoffObjectInputSchema,
  type CoffObject,
  type InspectCoffObjectInput,
} from "../../domain/native/coffObject.js";
import type { Result } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { CoffObjectPort } from "../../ports/binaryDiagnostics/CoffObjectPort.js";
import * as inspection from "../ArtifactInspectionExecution.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { BinaryDiagnosticService } from "./BinaryDiagnosticService.js";

const OPERATION = "inspect_coff_object";

export class CoffObjectService extends BinaryDiagnosticService<CoffObjectPort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectCoffObjectInputSchema,
        outputSchema: coffObjectSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "COFF object provider returned malformed output or changed artifact identity.",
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
  report: CoffObject,
  input: InspectCoffObjectInput,
): boolean => {
  const { page, coverage } = report;
  const rows = report[input.view];
  const others = (["sections", "symbols", "relocations"] as const).filter(
    (view) => view !== input.view,
  );
  const end = input.offset + rows.length;
  return (
    page.view === input.view &&
    page.offset === input.offset &&
    page.limit === input.limit &&
    page.returned === rows.length &&
    page.total === coverage[input.view].total &&
    others.every((view) => report[view].length === 0) &&
    rows.length ===
      Math.min(input.limit, Math.max(0, page.total - input.offset)) &&
    page.next_offset === (end < page.total ? end : null) &&
    coverage.sections.total === report.header.section_count &&
    coverage.symbols.slots === report.header.symbol_count
  );
};
