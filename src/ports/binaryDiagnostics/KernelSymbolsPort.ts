import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InspectKernelSymbolsInput,
  KernelSymbols,
} from "../../domain/native/kernelSymbols.js";
import type { Result } from "../../domain/result.js";

export interface KernelSymbolsPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectKernelSymbolsInput,
    options?: ExecutionOptions,
  ): Promise<Result<KernelSymbols, AnalysisError>>;
}
