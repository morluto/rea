import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  CppClasses,
  InspectCppClassesInput,
} from "../../domain/native/cppClasses.js";
import type { Result } from "../../domain/result.js";

export interface CppClassesPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectCppClassesInput,
    options?: ExecutionOptions,
  ): Promise<Result<CppClasses, AnalysisError>>;
}
