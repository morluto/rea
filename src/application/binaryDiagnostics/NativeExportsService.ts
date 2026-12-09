import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { NativeExportsPort } from "../../ports/binaryDiagnostics/NativeExportsPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inspectNativeExportsInputSchema,
  nativeExportsSchema,
} from "../../domain/native/nativeExports.js";
import type { Result } from "../../domain/result.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";
import { observedFileEvidence } from "../observedFileEvidence.js";

const OPERATION = "inspect_native_exports";

/** Shared caller validation, output parsing and Evidence provenance for CLI/MCP. */
export class NativeExportsService {
  constructor(readonly provider: NativeExportsPort) {}

  close(): Promise<void> {
    return this.provider.close?.() ?? Promise.resolve();
  }

  /** Read one explicitly selected PE or ELF image's export table. */
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectNativeExportsInputSchema,
        outputSchema: nativeExportsSchema,
        provider: this.provider,
        invalidOutputMessage:
          "Native export reader returned malformed output or changed artifact identity.",
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path,
        buildEvidence: (value, identity, parameters) =>
          observedFileEvidence(value, identity, OPERATION, parameters, [], {
            format: value.format,
          }),
      },
      rawInput,
      options,
    );
  }
}
