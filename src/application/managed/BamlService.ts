import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { BamlPort } from "../../ports/managed/BamlPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  BAML_HEADER_BYTES,
  bamlDocumentSchema,
  inspectBamlInputSchema,
} from "../../domain/managed/baml.js";
import type { Result } from "../../domain/result.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_baml";

/** Shared caller validation, output parsing and Evidence provenance for CLI and MCP. */
export class BamlService {
  constructor(readonly provider: BamlPort) {}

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
        inputSchema: inspectBamlInputSchema,
        outputSchema: bamlDocumentSchema,
        provider: this.provider,
        invalidOutputMessage:
          "BAML provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path &&
          report.artifact.bytes <= parameters.max_file_bytes &&
          report.coverage.records <= parameters.max_records &&
          report.coverage.elements <= parameters.max_elements &&
          report.elements.length === report.coverage.elements,
        buildEvidence: (value, identity, parameters) =>
          observedFileEvidence(value, identity, OPERATION, parameters, [
            { kind: "file-offset-range", start: 0, end: BAML_HEADER_BYTES },
            {
              kind: "file-offset-range",
              start: BAML_HEADER_BYTES,
              end: value.artifact.bytes,
            },
          ]),
      },
      rawInput,
      options,
    );
  }
}
