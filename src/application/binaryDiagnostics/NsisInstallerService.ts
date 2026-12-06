import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { NsisInstallerPort } from "../../ports/binaryDiagnostics/NsisInstallerPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  inspectNsisInstallerInputSchema,
  nsisInstallerSchema,
} from "../../domain/native/nsisInstaller.js";
import { peSubjectArchitecture } from "../../domain/peMachine.js";
import type { Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_nsis_installer";

/** Shared caller validation, output parsing and Evidence provenance for CLI/MCP. */
export class NsisInstallerService {
  constructor(readonly provider: NsisInstallerPort) {}

  close(): Promise<void> {
    return this.provider.close?.() ?? Promise.resolve();
  }

  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const selectedParameters = callerAnalysisParameters(rawInput);
    return executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectNsisInstallerInputSchema,
        outputSchema: nsisInstallerSchema,
        provider: this.provider,
        invalidOutputMessage:
          "NSIS installer provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path &&
          report.artifact.bytes <= parameters.max_file_bytes,
        buildEvidence: (value, identity, parameters) => {
          const architecture = peSubjectArchitecture(
            value.machine,
            value.format,
          );
          const locations = [
            { kind: "artifact-path" as const, path: value.artifact.path },
            {
              kind: "file-offset-range" as const,
              start: value.first_header_offset,
              end: value.data_end,
            },
          ];
          return createEvidence(
            {
              path: value.artifact.path,
              format: "pe",
              sha256: value.artifact.sha256,
              ...(architecture === undefined ? {} : { architecture }),
            },
            identity,
            {
              operation: OPERATION,
              parameters: selectedParameters(parameters),
              result: value,
              confidence: "derived",
              limitations: value.limitations,
              locations,
            },
          );
        },
      },
      rawInput,
      options,
    );
  }
}
