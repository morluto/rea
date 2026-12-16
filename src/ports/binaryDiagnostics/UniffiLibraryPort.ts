import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InspectUniffiLibraryInput,
  UniffiLibrary,
} from "../../domain/native/uniffiLibrary.js";
import type { Result } from "../../domain/result.js";

/** Stable read and UniFFI interface recovery, without loading or calling the library. */
export interface UniffiLibraryPort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: InspectUniffiLibraryInput,
    options?: ExecutionOptions,
  ): Promise<Result<UniffiLibrary, AnalysisError>>;
}
