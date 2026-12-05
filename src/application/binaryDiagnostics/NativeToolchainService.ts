import {
  machoSelectionAnswersArchitecture,
  machoSliceFamily,
  metadataReportSubjectFacts,
} from "../../domain/apple/machoTargetSelection.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { NativeToolchainPort } from "../../ports/binaryDiagnostics/NativeToolchainPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  identifyNativeToolchainInputSchema,
  nativeToolchainSchema,
  reportedToolchainVersionBytes,
  type IdentifyNativeToolchainInput,
  type NativeToolchainReport,
} from "../../domain/native/nativeToolchain.js";
import type { Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { artifactRangeLocation } from "./artifactRange.js";

const OPERATION = "identify_native_toolchain";

/** Shared caller validation, output parsing and Evidence provenance for CLI/MCP. */
export class NativeToolchainService {
  constructor(readonly provider: NativeToolchainPort) {}

  close(): Promise<void> {
    return this.provider.close?.() ?? Promise.resolve();
  }

  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: identifyNativeToolchainInputSchema,
        outputSchema: nativeToolchainSchema,
        provider: this.provider,
        invalidOutputMessage:
          "Native toolchain provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path &&
          validReport(report, parameters),
        buildEvidence: (value, identity, parameters) =>
          observedFileEvidence(
            value,
            identity,
            OPERATION,
            callerAnalysisParameters(rawInput)(parameters),
            value.markers.flatMap((marker) =>
              marker.locations.map((location) =>
                artifactRangeLocation({
                  offset: location.offset,
                  bytes: Math.max(1, location.text.length),
                }),
              ),
            ),
            metadataReportSubjectFacts(value),
          ),
      },
      rawInput,
      options,
    );
  }
}

const validReport = (
  report: NativeToolchainReport,
  input: IdentifyNativeToolchainInput,
): boolean => {
  if (report.artifact.bytes > input.max_file_bytes) return false;
  if (report.coverage.examined_bytes > input.max_scan_bytes) return false;
  if (reportedToolchainVersionBytes(report.markers) > input.max_version_bytes)
    return false;
  const requested = input.architecture;
  if (!machoSelectionAnswersArchitecture(report.selected_slice, requested))
    return false;
  // Reports name the CPU family; arm64e and arm64e.x1 select arm64 slices.
  return (
    requested === undefined ||
    report.architecture === machoSliceFamily(requested)
  );
};
