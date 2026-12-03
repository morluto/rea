import { sha256Hex } from "../../kernel/sha256Hex.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { FirmwareLiteralPoolsPort } from "../../ports/binaryDiagnostics/FirmwareLiteralPoolsPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import {
  createImmutableEvidenceSteps,
  type Evidence,
} from "../../domain/evidence.js";
import { freezeOwnedJsonSnapshotSteps } from "../../domain/immutableJson.js";
import {
  firmwareLiteralPoolsReportSchema,
  inspectFirmwareLiteralPoolsInputSchema,
  type FirmwareLiteralPoolsReport,
  type InspectFirmwareLiteralPoolsInput,
} from "../../domain/firmware/firmwareLiteralPools.js";
import { validateLiteralPoolAddressAlignment } from "../../domain/firmware/firmwareLiteralPoolScanner.js";
import { err, ok, type Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_firmware_literal_pools";

const validLiteralPoolsReport = (
  report: FirmwareLiteralPoolsReport,
  input: InspectFirmwareLiteralPoolsInput,
): boolean => {
  if (report.artifact.path !== input.path) return false;
  if (report.isa !== input.isa) return false;
  if (report.artifact.bytes > input.max_file_bytes) return false;
  if (report.references.length > input.max_references) return false;
  if (report.references.length !== report.counts.resolved_pool_loads)
    return false;
  if (report.coverage.retained_references !== report.references.length)
    return false;
  if (report.coverage.omitted_references !== 0) return false;
  if (report.scan_range.scanned_bytes > input.max_scan_bytes) return false;
  if (report.scan_range.end > report.artifact.bytes) return false;
  return true;
};

type FirmwareLiteralPoolsEvidenceParameters = Readonly<
  Record<string, string | number | boolean | null>
>;

const buildEvidenceObservation = (
  value: FirmwareLiteralPoolsReport,
  selected: Readonly<Record<string, unknown>>,
) => {
  const { svd_xml, ...restSelected } = selected;
  const evidenceParams =
    typeof svd_xml !== "string"
      ? restSelected
      : {
          ...restSelected,
          svd_xml_sha256: sha256Hex(svd_xml),
        };
  return {
    operation: OPERATION,
    parameters: evidenceParams as FirmwareLiteralPoolsEvidenceParameters,
    result: value,
    confidence: "derived" as const,
    limitations: value.limitations,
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
export class FirmwareLiteralPoolsService {
  constructor(readonly provider: FirmwareLiteralPoolsPort) {}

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
        inputSchema: inspectFirmwareLiteralPoolsInputSchema,
        outputSchema: firmwareLiteralPoolsReportSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "Firmware literal-pools provider returned malformed output or mismatched artifact identity.",
        checkInput: (input) => {
          const staticCheck = validateLiteralPoolAddressAlignment({
            isa: input.isa,
            baseAddressHex: input.base_address,
            scanOffset: input.scan_offset,
          });
          if (staticCheck.issues.length > 0) {
            return err(
              new AnalysisInputError(OPERATION, undefined, staticCheck.issues),
            );
          }
          return ok(undefined);
        },
        toParameters: (input) => input,
        validateReport: validLiteralPoolsReport,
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
