import type { Logger } from "pino";

import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import {
  retainCloseOutcome,
  type CloseValue,
} from "../domain/engineCloseReport.js";
import { err, ok, type Result } from "../domain/result.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  cancelledBy,
  isAborted,
  type AnalysisCancelledError,
} from "../domain/analysisErrorCore.js";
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

const retainedSessionCleanup = (error: AnalysisError): AnalysisError =>
  error.cleanupIncomplete ? error.bindCleanupRetry(CLOSE_RETRY) : error;

export const closeWithSessionResources =
  (options: Omit<SessionLifecycleOptions, "session">) =>
  async <Value extends CloseValue>(
    closeSession: () => Promise<Result<Value, AnalysisError>>,
  ): Promise<Result<Value, AnalysisError>> => {
    const { logger } = options;
    const [sessionClose, resourceClose] = await Promise.allSettled([
      closeResult(closeSession),
      closeResult(sessionResourceCleanupRetry(options, "close_binary")),
    ]);
    if (sessionClose.status === "rejected") {
      if (resourceClose.status === "rejected")
        logger.warn(
          {
            error: errorMessage(resourceClose.reason),
          },
          "MCP resource cleanup threw while closing the session",
        );
      else if (!resourceClose.value.ok)
        logger.warn(
          { error: resourceClose.value.error.message },
          "MCP resource cleanup failed while closing the session",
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
        retainedSessionCleanup(processCaptureFailureForClose(resources.error)),
        closed,
      ),
    );
  };

export const sessionResourceCleanupRetry =
  (
    {
      artifactResources,
      closeProcessResources,
    }: Pick<
      SessionLifecycleOptions,
      "artifactResources" | "closeProcessResources"
    >,
    operation: "close_binary" | "reset_investigation",
    signal?: AbortSignal,
  ) =>
  async (): Promise<Result<null, AnalysisError>> => {
    let firstFailure:
      | { readonly cancellation?: AnalysisCancelledError }
      | undefined;
    const observe = (result: Result<null, AnalysisError>) => {
      if (!result.ok)
        firstFailure ??= isAborted(signal)
          ? { cancellation: cancelledBy(operation, signal) }
          : {};
      return result;
    };
    const [process, artifacts] = await Promise.all([
      closeProcessResources().then(observe),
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
          return observe(err(error));
        },
      ),
    ]);
    const cleanup =
      !process.ok && !artifacts.ok
        ? err(
            analysisErrorWithCleanupDependencies(
              process.error,
              artifacts.error,
              operation,
            ),
          )
        : process.ok
          ? artifacts
          : process;
    const cancellation = firstFailure?.cancellation;
    return cleanup.ok || cancellation === undefined
      ? cleanup
      : err(
          analysisErrorWithCleanupDependencies(
            cancellation,
            cleanup.error,
            operation,
          ),
        );
  };
