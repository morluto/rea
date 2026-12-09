import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  ProtobufDescriptors,
  RecoverProtobufDescriptorsInput,
} from "../../domain/managed/protobufDescriptors.js";
import type { Result } from "../../domain/result.js";

/** Stable read and descriptor recovery, without loading or running the assembly. */
export interface ProtobufDescriptorsPort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: RecoverProtobufDescriptorsInput,
    options?: ExecutionOptions,
  ): Promise<Result<ProtobufDescriptors, AnalysisError>>;
}
