import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { err, type Result } from "../domain/result.js";
import {
  AnalysisError,
  type AnalysisCleanupReleaseClaim,
} from "../domain/analysisErrorBase.js";
import type { AnalysisClient } from "../ports/AnalysisProvider.js";
import type { EngineCloseReport } from "../domain/engineCloseReport.js";

export const closeAnalysisClient = async (
  client: AnalysisClient,
  providerId: string,
  options: Parameters<AnalysisClient["close"]>[0] = {},
  closeRejectionRelease?: AnalysisCleanupReleaseClaim,
): Promise<Result<EngineCloseReport | null, AnalysisError>> => {
  const reported = new Set<AnalysisError>();
  const report = (failure: AnalysisError): void => {
    if (reported.has(failure)) return;
    reported.add(failure);
    options.onCleanupFailure?.(failure);
  };
  let result: Result<EngineCloseReport | null, AnalysisError>;
  try {
    result = await client.close({
      ...options,
      ...(options.onCleanupFailure === undefined
        ? {}
        : { onCleanupFailure: report }),
    });
  } catch (cause: unknown) {
    if (cause instanceof AnalysisError && cause.cleanupIncomplete) {
      result = err(cause);
    } else {
      const failure = new ProviderCleanupError(
        providerId,
        ["provider-client"],
        { reason: "provider client close rejected unexpectedly" },
        { cause },
      );
      if (closeRejectionRelease !== undefined)
        failure.bindCleanupReleaseClaim(closeRejectionRelease);
      result = err(failure);
    }
  }
  if (!result.ok) report(result.error);
  return result;
};
