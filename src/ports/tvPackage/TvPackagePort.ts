import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Result } from "../../domain/result.js";
import type {
  InspectTizenPackageInput,
  InspectWebosPackageInput,
  TizenPackage,
  WebosPackage,
} from "../../domain/tvPackage/tvPackage.js";

/** Stable read and Tizen .wgt / webOS .ipk decoding without TV or emulator execution. */
export interface TvPackagePort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspectTizen(
    input: InspectTizenPackageInput,
    options?: ExecutionOptions,
  ): Promise<Result<TizenPackage, AnalysisError>>;
  inspectWebos(
    input: InspectWebosPackageInput,
    options?: ExecutionOptions,
  ): Promise<Result<WebosPackage, AnalysisError>>;
}
