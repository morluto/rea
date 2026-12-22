import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InspectMfcRuntimeClassesInput,
  MfcRuntimeClasses,
} from "../../domain/native/mfcRuntimeClasses.js";
import type { Result } from "../../domain/result.js";

export interface MfcRuntimeClassesPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectMfcRuntimeClassesInput,
    options?: ExecutionOptions,
  ): Promise<Result<MfcRuntimeClasses, AnalysisError>>;
}
