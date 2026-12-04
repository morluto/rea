import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { AutoitAutohotkeyPort } from "../../ports/binaryDiagnostics/AutoitAutohotkeyPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  autoitAutohotkeySchema,
  inspectAutoitAutohotkeyInputSchema,
  type AutoitAutohotkeyReport,
} from "../../domain/native/autoitAutohotkey.js";
import type { Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { artifactRangeLocation, insideArtifact } from "./artifactRange.js";

const OPERATION = "inspect_autoit_autohotkey";

/** Shared caller validation, output parsing and Evidence provenance for CLI/MCP. */
export class AutoitAutohotkeyService {
  constructor(readonly provider: AutoitAutohotkeyPort) {}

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
        inputSchema: inspectAutoitAutohotkeyInputSchema,
        outputSchema: autoitAutohotkeySchema,
        provider: this.provider,
        retainCompletedReport: true,
        invalidOutputMessage:
          "AutoIt and AutoHotkey provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path && validReport(report),
        buildEvidence: (value, identity, parameters) =>
          observedFileEvidence(
            value,
            identity,
            OPERATION,
            callerAnalysisParameters(rawInput)(parameters),
            [...value.autohotkey_scripts, ...value.autoit_containers].map(
              artifactRangeLocation,
            ),
            {
              format: value.format === "pe" ? "pe" : "file",
              ...(value.architecture === null
                ? {}
                : { architecture: value.architecture }),
            },
          ),
      },
      rawInput,
      options,
    );
  }
}

/** Every reported range lies inside the artifact. */
const validReport = (report: AutoitAutohotkeyReport): boolean =>
  [...report.autohotkey_scripts, ...report.autoit_containers].every(
    insideArtifact(report.artifact.bytes),
  );
