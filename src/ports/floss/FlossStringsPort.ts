import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Result } from "../../domain/result.js";
import type {
  FlossStrings,
  FlossScanSettings,
  InspectFlossStringsInput,
} from "../../domain/floss/flossStrings.js";

/** One admitted run: the validated request and its resolved controls. */
export interface FlossScanRequest {
  readonly input: InspectFlossStringsInput;
  readonly settings: FlossScanSettings;
}

/** Runs the caller-selected floss command against one stable local file. */
export interface FlossStringsPort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    request: FlossScanRequest,
    options?: ExecutionOptions,
  ): Promise<Result<FlossStrings, AnalysisError>>;
}
