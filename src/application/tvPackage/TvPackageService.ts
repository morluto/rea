import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { TvPackagePort } from "../../ports/tvPackage/TvPackagePort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  inspectTizenPackageInputSchema,
  inspectWebosPackageInputSchema,
  tizenPackageSchema,
  webosPackageSchema,
  type InspectTizenPackageInput,
  type InspectWebosPackageInput,
  type TizenPackage,
  type WebosPackage,
} from "../../domain/tvPackage/tvPackage.js";
import type { Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

/** Shared caller validation, output parsing and Evidence provenance for Tizen .wgt and webOS .ipk. */
export class TvPackageService {
  constructor(readonly provider: TvPackagePort) {}

  close(): Promise<void> {
    return this.provider.close();
  }

  inspectTizen(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const selectedParameters = callerAnalysisParameters(rawInput);
    return executeArtifactInspection<
      InspectTizenPackageInput,
      InspectTizenPackageInput,
      TizenPackage
    >(
      {
        operation: "inspect_tizen_package",
        inputSchema: inspectTizenPackageInputSchema,
        outputSchema: tizenPackageSchema,
        provider: {
          identity: this.provider.identity,
          inspect: (input, execOptions) =>
            this.provider.inspectTizen(input, execOptions),
        },
        invalidOutputMessage:
          "Tizen package provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path &&
          report.artifact.bytes <= parameters.max_file_bytes &&
          report.coverage.entries <= parameters.max_entries &&
          report.contents.length === report.coverage.entries,
        buildEvidence: (value, identity, parameters) =>
          createEvidence(
            {
              format: "file",
              path: value.artifact.path,
              sha256: value.artifact.sha256,
            },
            identity,
            {
              operation: "inspect_tizen_package",
              parameters: selectedParameters(parameters),
              result: value,
              confidence: "observed",
              limitations: value.coverage.limitations,
              locations: [{ kind: "artifact-path", path: value.artifact.path }],
            },
          ),
      },
      rawInput,
      options,
    );
  }

  inspectWebos(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const selectedParameters = callerAnalysisParameters(rawInput);
    return executeArtifactInspection<
      InspectWebosPackageInput,
      InspectWebosPackageInput,
      WebosPackage
    >(
      {
        operation: "inspect_webos_package",
        inputSchema: inspectWebosPackageInputSchema,
        outputSchema: webosPackageSchema,
        provider: {
          identity: this.provider.identity,
          inspect: (input, execOptions) =>
            this.provider.inspectWebos(input, execOptions),
        },
        invalidOutputMessage:
          "webOS package provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path &&
          report.artifact.bytes <= parameters.max_file_bytes &&
          report.coverage.entries <= parameters.max_entries &&
          report.contents.length === report.coverage.entries,
        buildEvidence: (value, identity, parameters) =>
          createEvidence(
            {
              format: "file",
              path: value.artifact.path,
              sha256: value.artifact.sha256,
            },
            identity,
            {
              operation: "inspect_webos_package",
              parameters: selectedParameters(parameters),
              result: value,
              confidence: "observed",
              limitations: value.coverage.limitations,
              locations: [{ kind: "artifact-path", path: value.artifact.path }],
            },
          ),
      },
      rawInput,
      options,
    );
  }
}
