import type {
  AnalysisExecution,
  ExecutionOptions,
  ProviderAvailability,
} from "../AnalysisProvider.js";
import type { JebOperation, JebRequest } from "../../domain/jeb/jebAnalysis.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Result } from "../../domain/result.js";

export type JebAnalysisAvailability =
  | (Extract<ProviderAvailability, { status: "available" }> & {
      readonly supportedOperations: readonly JebOperation[];
    })
  | Extract<ProviderAvailability, { status: "unavailable" }>;

export interface JebAnalysisPort {
  inspectAvailability(signal?: AbortSignal): Promise<JebAnalysisAvailability>;
  close(): Promise<void>;
  execute(
    request: JebRequest,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>>;
}
