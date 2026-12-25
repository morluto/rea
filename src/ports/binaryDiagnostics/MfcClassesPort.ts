import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InspectMfcClassesInput,
  MfcClasses,
} from "../../domain/native/mfcClasses.js";
import type { Result } from "../../domain/result.js";

export interface MfcClassesPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectMfcClassesInput,
    options?: ExecutionOptions,
  ): Promise<Result<MfcClasses, AnalysisError>>;
}
