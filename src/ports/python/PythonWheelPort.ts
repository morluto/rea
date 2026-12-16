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

/** Stable read and wheel ZIP/.dist-info decoding, independent of an installer or an index. */
export interface PythonWheelPort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: InspectPythonWheelInput,
    options?: ExecutionOptions,
  ): Promise<Result<PythonWheel, AnalysisError>>;
}
