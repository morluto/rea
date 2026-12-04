import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { currentAnalysisSettingOverride } from "../../domain/analysisOperationSnapshot.js";
import { selectedAnalysisSetting } from "../../domain/analysisSettingDefinitions.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  DEFAULT_FOOTPRINT_MAX_APERTURES,
  FIRMWARE_MAX_ENTRIES_SETTING,
  firmwareHardwareFootprintReportSchema,
  inspectFirmwareHardwareFootprintInputSchema,
  type FirmwareHardwareFootprintReport,
  type InspectFirmwareHardwareFootprintInput,
} from "../../domain/firmware/firmwareHardwareFootprint.js";
import type { Result } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { FirmwareHardwareFootprintPort } from "../../ports/binaryDiagnostics/FirmwareHardwareFootprintPort.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_firmware_hardware_footprint";

const validFootprintReport = (
  report: FirmwareHardwareFootprintReport,
  input: InspectFirmwareHardwareFootprintInput,
): boolean => {
  const maxApertures = selectedAnalysisSetting(
    input.max_apertures,
    currentAnalysisSettingOverride(FIRMWARE_MAX_ENTRIES_SETTING),
    DEFAULT_FOOTPRINT_MAX_APERTURES,
  ).value;
  if (report.artifact.path !== input.path) return false;
  if (report.artifact.size_bytes > input.max_file_bytes) return false;
  if (report.scan_range.start !== input.scan_offset) return false;
  if (report.scan_range.end > report.artifact.size_bytes) return false;
  if (report.coverage.examined_bytes > input.max_scan_bytes) return false;
  if (report.mmio_apertures.length > maxApertures) return false;
  return (
    report.counts.architecture_candidate_count ===
      report.architecture_candidates.length &&
    report.counts.mmio_aperture_count === report.mmio_apertures.length &&
    report.counts.soc_family_match_count === report.soc_family_matches.length &&
    report.counts.recommended_probe_count === report.recommended_probes.length
  );
};

/** Shared caller validation, output verification, and Evidence provenance for CLI/MCP. */
export class FirmwareHardwareFootprintService {
  constructor(readonly provider: FirmwareHardwareFootprintPort) {}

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
        inputSchema: inspectFirmwareHardwareFootprintInputSchema,
        outputSchema: firmwareHardwareFootprintReportSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "Firmware hardware footprint provider returned malformed output or mismatched artifact identity.",
        toParameters: (input) => input,
        validateReport: validFootprintReport,
        buildEvidence: (value, identity, parameters) => {
          const selected = callerAnalysisParameters(rawInput)(parameters);
          return createEvidence(
            {
              path: value.artifact.path,
              format: "file",
              sha256: value.artifact.sha256,
            },
            identity,
            {
              operation: OPERATION,
              parameters: selected,
              result: value,
              confidence: "derived",
              limitations: value.limitations,
              locations: [
                { kind: "artifact-path", path: value.artifact.path },
                {
                  kind: "file-offset-range",
                  start: value.scan_range.start,
                  end: value.scan_range.end,
                },
              ],
            },
          );
        },
      },
      rawInput,
      options,
    );
  }
}
