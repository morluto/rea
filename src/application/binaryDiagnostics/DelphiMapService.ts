import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import {
  DELPHI_MAP_OPERATION,
  delphiMapSchema,
  inspectDelphiMapInputSchema,
  type DelphiMapReport,
  type InspectDelphiMapInput,
} from "../../domain/native/delphiMap.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import {
  executeArtifactInspection,
  reportAtPath,
  type ArtifactInspectionPort,
} from "../ArtifactInspectionExecution.js";
import { observedWholeFileEvidenceFor } from "../observedFileEvidence.js";
import { BinaryDiagnosticService } from "./BinaryDiagnosticService.js";

export class DelphiMapService extends BinaryDiagnosticService<
  ArtifactInspectionPort<InspectDelphiMapInput, DelphiMapReport> & {
    close(): Promise<void>;
  }
> {
  inspect(rawInput: unknown, options?: ExecutionOptions) {
    return executeArtifactInspection(
      {
        operation: DELPHI_MAP_OPERATION,
        inputSchema: inspectDelphiMapInputSchema,
        outputSchema: delphiMapSchema,
        provider: this.provider,
        invalidOutputMessage:
          "MAP inspection returned malformed output or changed artifact identity.",
        validateReport: reportAtPath(
          (report: DelphiMapReport, input: InspectDelphiMapInput) =>
            report.artifact.bytes <= input.max_file_bytes &&
            report.collection === input.collection &&
            report.page.offset === input.offset &&
            report.page.limit === input.limit,
        ),
        buildEvidence: observedWholeFileEvidenceFor(
          DELPHI_MAP_OPERATION,
          callerAnalysisParameters(rawInput),
        ),
      },
      rawInput,
      options,
    );
  }
}
