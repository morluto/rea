import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectMfcClassesInputSchema,
  mfcClassesSchema,
  type InspectMfcClassesInput,
  type MfcClasses,
} from "../../domain/native/mfcClasses.js";
import type { Result } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { MfcClassesPort } from "../../ports/binaryDiagnostics/MfcClassesPort.js";
import * as inspection from "../ArtifactInspectionExecution.js";
import { BinaryDiagnosticService } from "./BinaryDiagnosticService.js";
import { observedPeEvidence } from "./observedPeEvidence.js";

const OPERATION = "inspect_mfc_classes";

export class MfcClassesService extends BinaryDiagnosticService<MfcClassesPort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectMfcClassesInputSchema,
        outputSchema: mfcClassesSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "MFC class provider returned malformed output or changed artifact identity.",
        validateReport: inspection.reportAtPath(validReport),
        buildEvidence: (value, identity, parameters) =>
          observedPeEvidence(value, identity, OPERATION, parameters),
      },
      rawInput,
      options,
    );
  }
}

const validReport = (
  { coverage, page, classes }: MfcClasses,
  input: InspectMfcClassesInput,
): boolean => {
  const end = input.offset + classes.length;
  return (
    coverage.serializable_classes <= coverage.total_classes &&
    page.kind === input.kind &&
    page.offset === input.offset &&
    page.limit === input.limit &&
    page.returned === classes.length &&
    page.total ===
      (input.kind === "all"
        ? coverage.total_classes
        : coverage.serializable_classes) &&
    classes.length ===
      Math.min(input.limit, Math.max(0, page.total - input.offset)) &&
    page.next_offset === (end < page.total ? end : null) &&
    classes.every(
      ({ index, vftable_link: link, vftables }) =>
        index < coverage.total_classes &&
        (link === "none") === (vftables.length === 0),
    )
  );
};
