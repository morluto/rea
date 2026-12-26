import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InspectMachoUnwindRangesInput,
  MachoUnwindRanges,
} from "../../domain/native/machoUnwindRanges.js";
import type { Result } from "../../domain/result.js";

export interface MachoUnwindRangesPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectMachoUnwindRangesInput,
    options?: ExecutionOptions,
  ): Promise<Result<MachoUnwindRanges, AnalysisError>>;
}
