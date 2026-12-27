import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  CoffObject,
  InspectCoffObjectInput,
} from "../../domain/native/coffObject.js";
import type { Result } from "../../domain/result.js";

export interface CoffObjectPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectCoffObjectInput,
    options?: ExecutionOptions,
  ): Promise<Result<CoffObject, AnalysisError>>;
}
