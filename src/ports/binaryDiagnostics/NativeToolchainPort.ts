import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  IdentifyNativeToolchainInput,
  NativeToolchainReport,
} from "../../domain/native/nativeToolchain.js";
import type { Result } from "../../domain/result.js";

export interface NativeToolchainPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: IdentifyNativeToolchainInput,
    options?: ExecutionOptions,
  ): Promise<Result<NativeToolchainReport, AnalysisError>>;
}
