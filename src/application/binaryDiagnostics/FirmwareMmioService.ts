import { sha256Hex } from "../../kernel/sha256Hex.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { FirmwareMmioPort } from "../../ports/binaryDiagnostics/FirmwareMmioPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import {
  createImmutableEvidenceSteps,
  type Evidence,
} from "../../domain/evidence.js";
import { freezeOwnedJsonSnapshotSteps } from "../../domain/immutableJson.js";
import {
  firmwareMmioReportSchema,
  inspectFirmwareMmioInputSchema,
  isLiteralPoolArchitecture,
  mmioAccessCountsMatch,
  type FirmwareMmioReport,
  type InspectFirmwareMmioInput,
} from "../../domain/firmware/firmwareMmio.js";
import { validateLiteralPoolAddressAlignment } from "../../domain/firmware/firmwareLiteralPoolScanner.js";
import { err, ok, type Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_firmware_mmio";

const SVD_TEXT_LIMITATION =
  "Inline svd_xml UTF-8 text is not retained in Evidence and is unavailable from this record; parameters.svd_xml_sha256 records the SHA-256 digest of the caller-supplied svd_xml.";

const validMmioReport = (
  report: FirmwareMmioReport,
  input: InspectFirmwareMmioInput,
): boolean =>
  report.artifact.path === input.path &&
  report.artifact.bytes <= input.max_file_bytes &&
  report.architecture === input.architecture &&
  report.mmio_only === input.mmio_only &&
  report.scan_range.start === input.scan_offset &&
  report.scan_range.end - report.scan_range.start <= input.max_scan_bytes &&
  report.scan_range.end <= report.artifact.bytes &&
  report.decoder.kind ===
    (isLiteralPoolArchitecture(input.architecture)
      ? "literal_pool"
      : "split_immediate") &&
  mmioAccessCountsMatch(report);

const buildEvidenceObservation = (
  value: FirmwareMmioReport,
  selected: Readonly<Record<string, unknown>>,
) => {
  const { svd_xml, ...restSelected } = selected;
  const supplied = typeof svd_xml === "string";
  return {
    operation: OPERATION,
    parameters: (supplied
      ? { ...restSelected, svd_xml_sha256: sha256Hex(svd_xml) }
      : restSelected) as Readonly<
      Record<string, string | number | boolean | null>
    >,
    result: value,
    confidence: "derived" as const,
    limitations: supplied
      ? [...value.limitations, SVD_TEXT_LIMITATION]
      : value.limitations,
    locations: [
      { kind: "artifact-path" as const, path: value.artifact.path },
      {
        kind: "file-offset-range" as const,
        start: value.scan_range.start,
        end: value.scan_range.end,
      },
    ],
  };
};

/** Shared caller validation, output parsing, and cooperative Evidence provenance for CLI/MCP. */
export class FirmwareMmioService {
  constructor(readonly provider: FirmwareMmioPort) {}

  close(): Promise<void> {
    return this.provider.close?.() ?? Promise.resolve();
  }

  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const selectCallerParameters = callerAnalysisParameters(rawInput);
    return executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectFirmwareMmioInputSchema,
        outputSchema: firmwareMmioReportSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "Firmware MMIO provider returned malformed output or mismatched artifact identity.",
        checkInput: (input) => {
          if (!isLiteralPoolArchitecture(input.architecture)) {
            return ok(undefined);
          }
          const staticCheck = validateLiteralPoolAddressAlignment({
            architecture: input.architecture,
            baseAddressHex: input.base_address,
            scanOffset: input.scan_offset,
          });
          return staticCheck.issues.length > 0
            ? err(
                new AnalysisInputError(
                  OPERATION,
                  undefined,
                  staticCheck.issues,
                ),
              )
            : ok(undefined);
        },
        toParameters: (input) => input,
        validateReport: validMmioReport,
        buildEvidence: {
          partialObservation: (report) => report,
          steps: function* (value, identity, parameters) {
            const snapshot = yield* freezeOwnedJsonSnapshotSteps(value);
            return yield* createImmutableEvidenceSteps(
              {
                path: snapshot.artifact.path,
                format: "file",
                sha256: snapshot.artifact.sha256,
              },
              identity,
              buildEvidenceObservation(
                snapshot,
                selectCallerParameters(parameters),
              ),
            );
          },
        },
      },
      rawInput,
      options,
    );
  }
}
