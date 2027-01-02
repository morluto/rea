import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  evmInstructionsSchema,
  inspectEvmInstructionsInputSchema,
} from "../../domain/evm/evmInstructions.js";
import type { Result } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { EvmInstructionsPort } from "../../ports/evm/EvmInstructionsPort.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_evm_instructions";

export class EvmInstructionsService {
  constructor(readonly provider: EvmInstructionsPort) {}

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
        inputSchema: inspectEvmInstructionsInputSchema,
        outputSchema: evmInstructionsSchema,
        provider: this.provider,
        invalidOutputMessage:
          "EVM disassembly returned malformed output or changed the selected carrier identity, encoding or fork.",
        validateReport: (report, input) =>
          report.artifact.path === input.path &&
          report.artifact.encoding === input.encoding &&
          report.artifact.bytes <= input.max_file_bytes &&
          report.fork === input.fork,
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
              ],
            },
          ),
      },
      rawInput,
      options,
    );
  }
}
