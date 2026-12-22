import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Result } from "../../domain/result.js";
import type {
  PlaywrightTrace,
  PlaywrightTraceLimits,
} from "../../domain/playwrightTrace/playwrightTrace.js";

export interface PlaywrightTracePort {
  inspect(
    path: string,
    limits: PlaywrightTraceLimits,
    signal?: AbortSignal,
  ): Promise<Result<PlaywrightTrace, AnalysisError>>;
}
