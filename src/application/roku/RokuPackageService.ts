import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { RokuPackagePort } from "../../ports/roku/RokuPackagePort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectRokuPackageInputSchema,
  rokuPackageSchema,
  type RokuPackage,
  type ResolvedRokuPackageInput,
} from "../../domain/roku/rokuPackage.js";
import { ok, type Result } from "../../domain/result.js";
import { resolveRokuPackageBudgets } from "../../config/rokuPackageBudgets.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { executeMappedArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_roku_package";

/** Shared caller validation, output parsing and Evidence provenance for CLI/MCP. */
export class RokuPackageService {
  constructor(
    readonly provider: RokuPackagePort,
    readonly environment: Readonly<Record<string, string | undefined>> = {},
  ) {}

  close(): Promise<void> {
    return this.provider.close();
  }

  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const selectedParameters = callerAnalysisParameters(rawInput);
    let resolved: ResolvedRokuPackageInput;
    return executeMappedArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectRokuPackageInputSchema,
        outputSchema: rokuPackageSchema,
        provider: this.provider,
        checkInput: (input) => {
          const result = resolveRokuPackageBudgets(
            input,
            selectedParameters(input),
            this.environment,
          );
          if (!result.ok) return result;
          resolved = result.value;
          return ok(undefined);
        },
        toParameters: () => resolved,
        invalidOutputMessage:
          "Roku package provider returned malformed output or changed artifact identity.",
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path &&
          validReport(report, parameters),
        buildEvidence: (value, identity, parameters) =>
          observedFileEvidence(
            value,
            identity,
            OPERATION,
            selectedParameters(parameters),
          ),
      },
      rawInput,
      options,
    );
  }
}

const validReport = (
  report: RokuPackage,
  input: {
    readonly max_file_bytes: number;
    readonly max_entries: number;
    readonly max_manifest_bytes: number;
    readonly max_source_bytes: number;
  },
): boolean =>
  report.artifact.bytes <= input.max_file_bytes &&
  report.coverage.entries <= input.max_entries &&
  report.coverage.entries === report.contents.length &&
  (report.manifest?.bytes ?? 0) <= input.max_manifest_bytes &&
  report.source_files.every((file) => file.bytes <= input.max_source_bytes);
