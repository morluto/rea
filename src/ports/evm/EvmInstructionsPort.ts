import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  EvmInstructionsReport,
  InspectEvmInstructionsInput,
} from "../../domain/evm/evmInstructions.js";
import type { Result } from "../../domain/result.js";
import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";

export interface EvmInstructionsPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectEvmInstructionsInput,
    options?: ExecutionOptions,
  ): Promise<Result<EvmInstructionsReport, AnalysisError>>;
}
