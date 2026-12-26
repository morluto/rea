import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InspectMachoFunctionStartsInput,
  MachoFunctionStarts,
} from "../../domain/native/machoFunctionStarts.js";
import type { Result } from "../../domain/result.js";

export interface MachoFunctionStartsPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectMachoFunctionStartsInput,
    options?: ExecutionOptions,
  ): Promise<Result<MachoFunctionStarts, AnalysisError>>;
}
