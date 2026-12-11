import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { ProtobufDescriptorsPort } from "../../ports/managed/ProtobufDescriptorsPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  protobufDescriptorsSchema,
  recoverProtobufDescriptorsInputSchema,
} from "../../domain/managed/protobufDescriptors.js";
import type { Result } from "../../domain/result.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "recover_protobuf_descriptors";

/** Shared caller validation, output parsing and Evidence provenance for CLI and MCP. */
export class ProtobufDescriptorsService {
  constructor(readonly provider: ProtobufDescriptorsPort) {}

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
        inputSchema: recoverProtobufDescriptorsInputSchema,
        outputSchema: protobufDescriptorsSchema,
        provider: this.provider,
        invalidOutputMessage:
          "Protobuf descriptor provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path &&
          report.descriptors
            .filter(({ source }) => source === "assembly")
            .reduce((total, { bytes }) => total + bytes, 0) <=
            parameters.max_descriptor_bytes,
        buildEvidence: (value, identity, parameters) =>
          observedFileEvidence(value, identity, OPERATION, parameters),
      },
      rawInput,
      options,
    );
  }
}
