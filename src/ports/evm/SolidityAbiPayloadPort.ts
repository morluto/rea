import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  DecodeSolidityAbiPayloadInput,
  SolidityAbiPayload,
} from "../../domain/evm/solidityAbiPayload.js";
import type { Result } from "../../domain/result.js";
import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";

export interface SolidityAbiPayloadPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: DecodeSolidityAbiPayloadInput,
    options?: ExecutionOptions,
  ): Promise<Result<SolidityAbiPayload, AnalysisError>>;
}
