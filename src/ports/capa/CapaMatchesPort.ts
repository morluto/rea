import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Result } from "../../domain/result.js";
import type {
  CapaMatches,
  CapaScanSettings,
  InspectCapaMatchesInput,
} from "../../domain/capa/capaMatches.js";

/** One admitted run: the validated request and its resolved controls. */
export interface CapaScanRequest {
  readonly input: InspectCapaMatchesInput;
  readonly settings: CapaScanSettings;
}

/** Runs the caller-selected capa command against one stable local file. */
export interface CapaMatchesPort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    request: CapaScanRequest,
    options?: ExecutionOptions,
  ): Promise<Result<CapaMatches, AnalysisError>>;
}
