import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InspectPythonWheelInput,
  PythonWheel,
} from "../../domain/python/wheel.js";
import type { Result } from "../../domain/result.js";

export interface PythonWheelPort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: InspectPythonWheelInput,
    options?: ExecutionOptions,
  ): Promise<Result<PythonWheel, AnalysisError>>;
}
