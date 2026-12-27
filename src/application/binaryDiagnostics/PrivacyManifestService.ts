import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  inspectPrivacyManifestsInputSchema,
  privacyManifestReportSchema,
} from "../../domain/apple/privacyManifestReport.js";
import type { Evidence } from "../../domain/evidence.js";
import type { Result } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { PrivacyManifestPort } from "../../ports/binaryDiagnostics/PrivacyManifestPort.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { ArtifactProviderService } from "../ArtifactProviderService.js";
import * as inspection from "../ArtifactInspectionExecution.js";
import { observedFileEvidence } from "../observedFileEvidence.js";

const OPERATION = "inspect_privacy_manifests";

export class PrivacyManifestService extends ArtifactProviderService<PrivacyManifestPort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectPrivacyManifestsInputSchema,
        outputSchema: privacyManifestReportSchema,
        provider: this.provider,
        invalidOutputMessage:
          "Privacy manifest provider returned malformed output or changed artifact identity.",
        validateReport: (report, input) => report.artifact.path === input.path,
        buildEvidence: (report, identity, parameters) =>
          observedFileEvidence(
            report,
            identity,
            OPERATION,
            callerAnalysisParameters(rawInput)(parameters),
            [],
            { format: report.artifact.format },
          ),
      },
      rawInput,
      options,
    );
  }
}
