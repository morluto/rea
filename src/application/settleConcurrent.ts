import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";

/**
 * Join independent read-only inspections before surfacing any failure so peers
 * finish handing retained resources to the owning scope first. Prefer physical
 * failures and incomplete-cleanup attributions over plain cancellation.
 */
export const settleConcurrent = async <T extends readonly unknown[]>(tasks: {
  [K in keyof T]: Promise<T[K]>;
}): Promise<T> => {
  const settled = await Promise.allSettled(tasks);
  const rejected = settled.flatMap((outcome) =>
    outcome.status === "rejected" ? [outcome.reason] : [],
  );
  if (rejected.length > 0) {
    const physical = rejected.findIndex(
      (cause) => !(cause instanceof AnalysisCancelledError),
    );
    const pending = rejected.filter(
      (cause): cause is AnalysisError =>
        cause instanceof AnalysisError && cause.cleanupIncomplete,
    );
    const first: unknown =
      physical >= 0 ? rejected[physical] : (pending[0] ?? rejected[0]);
    let failure = first;
    for (const sibling of new Set(pending)) {
      if (sibling === first) continue;
      const primary =
        failure instanceof AnalysisError
          ? failure
          : new ProviderAdapterError("rea", "doctor", { cause: failure });
      failure = analysisErrorWithCleanupDependencies(
        primary,
        sibling,
        "doctor",
      );
    }
    throw failure;
  }
  return settled.map((outcome) =>
    outcome.status === "fulfilled" ? outcome.value : undefined,
  ) as unknown as T;
};
