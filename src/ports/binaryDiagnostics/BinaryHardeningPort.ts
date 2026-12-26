import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  BinaryHardening,
  InspectBinaryHardeningInput,
} from "../../domain/native/binaryHardening.js";
import type { Result } from "../../domain/result.js";

export interface BinaryHardeningPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectBinaryHardeningInput,
    options?: ExecutionOptions,
  ): Promise<Result<BinaryHardening, AnalysisError>>;
}
