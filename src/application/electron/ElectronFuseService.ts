import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { ElectronFusePort } from "../../ports/electron/ElectronFusePort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  electronFuseReportSchema,
  inspectElectronFusesInputSchema,
} from "../../domain/electron/electronFuses.js";
import type { Evidence } from "../../domain/evidence.js";
import { createElectronFuseEvidence } from "../../domain/electron/electronFuseEvidence.js";
import type { Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { executeMappedArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_electron_fuses";

export class ElectronFuseService {
  constructor(readonly provider: ElectronFusePort) {}

  async close(): Promise<void> {
    await this.provider.close();
  }

  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const selectedParameters = callerAnalysisParameters(rawInput);
    return executeMappedArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectElectronFusesInputSchema,
        outputSchema: electronFuseReportSchema,
        provider: this.provider,
        toParameters: (input) => ({
          ...selectedParameters(input),
          path: input.path,
        }),
        invalidOutputMessage:
          "Electron fuse reader returned a malformed report or changed the selected artifact identity.",
        validateReport: (report, parameters) =>
          report.artifact.selected_path === parameters.path,
        buildEvidence: (report, identity, parameters) =>
          createElectronFuseEvidence(parameters, report, identity),
      },
      rawInput,
      options,
    );
  }
}
