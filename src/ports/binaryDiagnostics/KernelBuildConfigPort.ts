import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InspectKernelBuildConfigInput,
  KernelBuildConfig,
} from "../../domain/native/kernelBuildConfig.js";
import type { Result } from "../../domain/result.js";

export interface KernelBuildConfigPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectKernelBuildConfigInput,
    options?: ExecutionOptions,
  ): Promise<Result<KernelBuildConfig, AnalysisError>>;
}
