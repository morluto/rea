import type { Logger } from "pino";

import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import {
  retainCloseOutcome,
  type CloseValue,
} from "../domain/engineCloseReport.js";
import { err, ok, type Result } from "../domain/result.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import type { AnalysisCleanupRetry } from "../domain/analysisErrorRecovery.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { processCaptureFailureForClose } from "../process/capture/ProcessCaptureError.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  ArtifactReaderFailure,
  bindArtifactFileCleanup,
  type ArtifactResourceScope,
} from "../resources/index.js";

export interface SessionLifecycleOptions {
  readonly session: BinarySessionPort;
  readonly logger: Logger;
  readonly artifactResources: ArtifactResourceScope;
  readonly closeProcessResources: () => Promise<Result<null, AnalysisError>>;
  /**
   * Retry retained ADB UI cleanup whose recovered results are recorded as
   * this investigation's Evidence. Reset joins it before saving or clearing
   * records, and stays blocked while it cannot settle.
   */
  readonly reconcileRetainedAdbUi?: (
    operation: string,
  ) => Promise<Result<null, AnalysisError>>;
}

const closeResult = async <Value>(
  close: () => Promise<Result<Value, AnalysisError>>,
): Promise<Result<Value, AnalysisError>> => {
  try {
    return await close();
  } catch (cause: unknown) {
    if (cause instanceof AnalysisError) return err(cause);
    throw cause;
  }
};

export const CLOSE_RETRY: AnalysisCleanupRetry = { operation: "close_binary" };

const retainedProcessCleanup = (error: AnalysisError): AnalysisError =>
  error.cleanupIncomplete ? error.bindCleanupRetry(CLOSE_RETRY) : error;

export const closeWithProcessResources =
  ({
    logger,
    closeProcessResources,
  }: Pick<SessionLifecycleOptions, "logger" | "closeProcessResources">) =>
  async <Value extends CloseValue>(
    closeSession: () => Promise<Result<Value, AnalysisError>>,
  ): Promise<Result<Value, AnalysisError>> => {
    const [sessionClose, resourceClose] = await Promise.allSettled([
      closeResult(closeSession),
      closeResult(closeProcessResources),
    ]);
    if (sessionClose.status === "rejected") {
      if (resourceClose.status === "rejected")
        logger.warn(
          {
            error: errorMessage(resourceClose.reason),
          },
          "Process capture cleanup threw while closing the session",
        );
      else if (!resourceClose.value.ok)
        logger.warn(
          { error: resourceClose.value.error.message },
          "Process capture cleanup failed while closing the session",
        );
      throw sessionClose.reason;
    }
    if (resourceClose.status === "rejected") throw resourceClose.reason;
    const closed = sessionClose.value;
    const resources = resourceClose.value;
    if (!closed.ok) {
      if (resources.ok) return closed;
      const combined = retainCloseOutcome(
        analysisErrorWithCleanupDependencies(closed.error, resources.error),
        closed,
      );
      return err(
        closed.error.cleanupRetry === undefined
          ? combined
          : combined.bindCleanupRetry(CLOSE_RETRY),
      );
    }
    if (resources.ok) return closed;
    return err(
      retainCloseOutcome(
        retainedProcessCleanup(processCaptureFailureForClose(resources.error)),
        closed,
      ),
    );
  };

export const resetCleanupRetry =
  (
    {
      artifactResources,
      closeProcessResources,
      reconcileRetainedAdbUi,
    }: Pick<
      SessionLifecycleOptions,
      "artifactResources" | "closeProcessResources" | "reconcileRetainedAdbUi"
    >,
    operation: string,
  ) =>
  async (): Promise<Result<null, AnalysisError>> => {
    const [process, artifacts, adbUi] = await Promise.all([
      closeProcessResources(),
      artifactResources.retryCleanup().then(
        () => ok(null),
        (cause: unknown) => {
          const observation = ArtifactReaderFailure.cleanupObservation(
            cause,
            "MCP artifact resources",
          );
          const error = new ProviderCleanupError(
            "rea",
            observation.resources,
            { reason: observation.reason },
            { cause, operation },
          );
          bindArtifactFileCleanup(cause, error);
          return err(error);
        },
      ),
      closeResult(async () =>
        reconcileRetainedAdbUi === undefined
          ? ok(null)
          : reconcileRetainedAdbUi(operation),
      ),
    ]);
    const failures = [process, artifacts, adbUi].filter((result) => !result.ok);
    const [firstFailure, ...restFailures] = failures;
    if (firstFailure === undefined) return ok(null);
    let combined = firstFailure.error;
    for (const failure of restFailures)
      combined = analysisErrorWithCleanupDependencies(
        combined,
        failure.error,
        operation,
      );
    return err(combined);
  };
