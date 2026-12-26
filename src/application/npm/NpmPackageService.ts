import { ArtifactProviderService } from "../ArtifactProviderService.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { NpmPackagePort } from "../../ports/npm/NpmPackagePort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectNpmPackageInputSchema,
  npmPackageSchema,
  type InspectNpmPackageInput,
  type NpmPackage,
} from "../../domain/npm/npmPackage.js";
import type { Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { observedFileEvidenceFor } from "../observedFileEvidence.js";
import * as inspection from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_npm_package";

export class NpmPackageService extends ArtifactProviderService<NpmPackagePort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const selectedParameters = callerAnalysisParameters(rawInput);
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectNpmPackageInputSchema,
        outputSchema: npmPackageSchema,
        provider: this.provider,
        invalidOutputMessage:
          "npm package provider returned malformed output or changed artifact identity.",
        validateReport: inspection.reportAtPath(validReport),
        buildEvidence: observedFileEvidenceFor(OPERATION, selectedParameters),
      },
      rawInput,
      options,
    );
  }
}

const validReport = (
  report: NpmPackage,
  input: Pick<
    InspectNpmPackageInput,
    "max_file_bytes" | "max_entries" | "max_manifest_bytes"
  >,
): boolean =>
  report.artifact.bytes <= input.max_file_bytes &&
  report.coverage.entries === report.contents.length &&
  report.coverage.entries <= input.max_entries &&
  report.coverage.examined_manifest_bytes <= input.max_manifest_bytes &&
  report.coverage.bundled_packages_read <= report.coverage.bundled_packages;
