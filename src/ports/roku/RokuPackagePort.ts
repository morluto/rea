import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  ResolvedRokuPackageInput,
  RokuPackage,
} from "../../domain/roku/rokuPackage.js";
import type { Result } from "../../domain/result.js";

/** Stable read and Roku package ZIP decoding, independent of a device or sideloading. */
export interface RokuPackagePort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: ResolvedRokuPackageInput,
    options?: ExecutionOptions,
  ): Promise<Result<RokuPackage, AnalysisError>>;
}
