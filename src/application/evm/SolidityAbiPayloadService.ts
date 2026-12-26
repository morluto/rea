import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  decodeSolidityAbiPayloadInputSchema,
  solidityAbiPayloadSchema,
} from "../../domain/evm/solidityAbiPayload.js";
import type { Result } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { SolidityAbiPayloadPort } from "../../ports/evm/SolidityAbiPayloadPort.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "decode_solidity_abi_payload";

export class SolidityAbiPayloadService {
  constructor(readonly provider: SolidityAbiPayloadPort) {}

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
        inputSchema: decodeSolidityAbiPayloadInputSchema,
        outputSchema: solidityAbiPayloadSchema,
        provider: this.provider,
        invalidOutputMessage:
          "ABI payload decoding returned malformed output or changed the selected files or function.",
        validateReport: (report, input) =>
          report.artifact.path === input.path &&
          report.artifact.encoding === input.encoding &&
          report.artifact.bytes <= input.max_file_bytes &&
          report.payload.role === input.role &&
          report.abi.path === input.abi_path &&
          report.abi.bytes <= input.max_abi_bytes &&
          (input.role !== "return_data" ||
            (report.candidates.length > 0 &&
              report.candidates.every(
                (candidate) =>
                  candidate.kind === "function" &&
                  candidate.signature === input.function,
              ))),
        buildEvidence: (report, identity, parameters) =>
          createEvidence(
            {
              path: report.artifact.path,
              format: "file",
              sha256: report.artifact.sha256,
            },
            identity,
            {
              operation: OPERATION,
              parameters: callerAnalysisParameters(rawInput)(parameters),
              result: report,
              confidence: "derived",
              limitations: report.limitations,
              locations: [
                { kind: "artifact-path", path: report.artifact.path },
                { kind: "artifact-path", path: report.abi.path },
              ],
            },
          ),
      },
      rawInput,
      options,
    );
  }
}
