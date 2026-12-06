import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { SquirrelPackagePort } from "../../ports/squirrel/SquirrelPackagePort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectSquirrelPackageInputSchema,
  squirrelPackageSchema,
  type InspectSquirrelPackageInput,
  type SquirrelPackage,
} from "../../domain/squirrel/squirrelPackage.js";
import type { Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_squirrel_package";

/** Shared caller validation, output parsing and Evidence provenance for CLI/MCP. */
export class SquirrelPackageService {
  constructor(readonly provider: SquirrelPackagePort) {}

  close(): Promise<void> {
    return this.provider.close();
  }

  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const selectedParameters = callerAnalysisParameters(rawInput);
    return executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectSquirrelPackageInputSchema,
        outputSchema: squirrelPackageSchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "Squirrel package provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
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

/** The report stays within the caller's budgets and its own counts agree. */
const validReport = (
  report: SquirrelPackage,
  input: InspectSquirrelPackageInput,
): boolean =>
  report.artifact.bytes <= input.max_file_bytes &&
  (report.setup?.members.length ?? 0) +
    report.packages.reduce((total, entry) => total + entry.entries, 0) <=
    input.max_entries &&
  (report.setup?.members.length ?? 0) <= input.max_entries &&
  report.packages.every(
    (entry) =>
      entry.entries <= input.max_entries &&
      entry.app_files.length <= entry.entries &&
      (entry.source === "selected-file" ||
        entry.bytes <= input.max_package_bytes ||
        report.setup?.payload?.content === "package"),
  ) &&
  (report.kind === "setup") === (report.setup !== null);
