import type {
  AnalysisExecution,
  ExecutionOptions,
  ProviderAvailability,
} from "../AnalysisProvider.js";
import type {
  HarmonyAbcOperation,
  HarmonyAbcRequest,
} from "../../domain/harmony/harmonyAbcAnalysis.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Result } from "../../domain/result.js";

export type HarmonyAbcAnalysisAvailability =
  | (Extract<ProviderAvailability, { status: "available" }> & {
      readonly supportedOperations: readonly HarmonyAbcOperation[];
    })
  | Extract<ProviderAvailability, { status: "unavailable" }>;

export interface HarmonyAbcAnalysisPort {
  close?(): Promise<void>;
  execute(
    request: HarmonyAbcRequest,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>>;
}
