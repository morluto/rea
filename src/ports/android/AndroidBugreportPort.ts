import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InspectAndroidBugreportInput,
  AndroidBugreport,
} from "../../domain/android/bugreport.js";
import type { Result } from "../../domain/result.js";

/** Stable read and bugreport ZIP/dumpstate indexing, independent of a device or ADB. */
export interface AndroidBugreportPort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: InspectAndroidBugreportInput,
    options?: ExecutionOptions,
  ): Promise<Result<AndroidBugreport, AnalysisError>>;
}
