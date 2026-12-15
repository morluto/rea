import { ArtifactProviderService } from "../ArtifactProviderService.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { VsixPackagePort } from "../../ports/vsix/VsixPackagePort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectVsixPackageInputSchema,
  vsixPackageSchema,
  type VsixPackage,
} from "../../domain/vsix/vsixPackage.js";
import type { Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { observedFileEvidenceFor } from "../observedFileEvidence.js";
import * as inspection from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_vsix_package";

/** Shared caller validation, output parsing and Evidence provenance for CLI/MCP. */
export class VsixPackageService extends ArtifactProviderService<VsixPackagePort> {
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const selectedParameters = callerAnalysisParameters(rawInput);
    return inspection.executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectVsixPackageInputSchema,
        outputSchema: vsixPackageSchema,
        provider: this.provider,
        invalidOutputMessage:
          "VS Code vsix provider returned malformed output or changed artifact identity.",
        validateReport: inspection.reportAtPath(validReport),
        buildEvidence: observedFileEvidenceFor(OPERATION, selectedParameters),
      },
      rawInput,
      options,
    );
  }
}

const validReport = (
  report: VsixPackage,
  input: {
    readonly max_file_bytes: number;
    readonly max_entries: number;
    readonly max_manifest_bytes: number;
    readonly max_member_bytes: number;
  },
): boolean => {
  if (
    report.artifact.bytes > input.max_file_bytes ||
    report.coverage.entries > input.max_entries ||
    // VSIX manifest, extension manifest, default titles, and directory main manifest.
    report.coverage.examined_manifest_bytes > input.max_manifest_bytes * 4 ||
    (report.vsixmanifest?.bytes ?? 0) > input.max_manifest_bytes ||
    (report.package_json?.bytes ?? 0) > input.max_manifest_bytes ||
    report.interesting_members.some(
      (member) =>
        member.sha256 !== null &&
        member.bytes !== null &&
        member.bytes > input.max_member_bytes,
    )
  )
    return false;
  return report.coverage.entries === report.contents.length;
};
