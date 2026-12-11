import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { UniffiLibraryPort } from "../../ports/binaryDiagnostics/UniffiLibraryPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectUniffiLibraryInputSchema,
  uniffiLibrarySchema,
} from "../../domain/native/uniffiLibrary.js";
import type { Result } from "../../domain/result.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_uniffi_library";

/** Shared caller validation, output parsing and Evidence provenance for CLI and MCP. */
export class UniffiLibraryService {
  constructor(readonly provider: UniffiLibraryPort) {}

  close(): Promise<void> {
    return this.provider.close();
  }

  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectUniffiLibraryInputSchema,
        outputSchema: uniffiLibrarySchema,
        provider: this.provider,
        invalidOutputMessage:
          "UniFFI library provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path &&
          report.artifact.bytes <= parameters.max_file_bytes &&
          report.coverage.exports <= parameters.max_entries &&
          report.coverage.uniffi_exports <= report.coverage.exports,
        buildEvidence: (value, identity, parameters) =>
          observedFileEvidence(value, identity, OPERATION, parameters),
      },
      rawInput,
      options,
    );
  }
}
