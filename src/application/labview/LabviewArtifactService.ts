import { ArtifactProviderService } from "../ArtifactProviderService.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { LabviewArtifactPort } from "../../ports/labview/LabviewArtifactPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectLabviewArtifactInputSchema,
  labviewArtifactSchema,
} from "../../domain/labview/labviewArtifact.js";
import type { Result } from "../../domain/result.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";
import { observedFileEvidenceFor } from "../observedFileEvidence.js";

const OPERATION = "inspect_labview_artifact";

export class LabviewArtifactService extends ArtifactProviderService<LabviewArtifactPort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectLabviewArtifactInputSchema,
        outputSchema: labviewArtifactSchema,
        provider: this.provider,
        invalidOutputMessage:
          "LabVIEW RSRC reader returned malformed output or changed the selected artifact identity.",
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path,
        buildEvidence: observedFileEvidenceFor(OPERATION),
      },
      rawInput,
      options,
    );
  }
}
