import type {
  BrowserObservationFailureReason,
  BrowserObservationOperation,
} from "./browserObservationErrors.js";
import {
  AnalysisError,
  type AnalysisCleanupObservation,
  type AnalysisErrorOptions,
  type ExclusiveLimitOrRemediation,
} from "./analysisErrorBase.js";
import { AnalysisCancelledError } from "./analysisErrorCore.js";
import { errorMessage } from "../kernel/errorMessage.js";
import type { JsonValue } from "./jsonValue.js";
import { ProviderCleanupError } from "./providerCleanupError.js";

/** Describe browser cleanup failure without discarding its resource evidence. */
export const browserCleanupObservation = (
  cause: unknown,
): AnalysisCleanupObservation => {
  if (cause instanceof AnalysisError && cause.cleanup !== undefined)
    return cause.cleanup;
  // The cleanup owner keeps its concrete failure separately from generic guidance.
  const reason =
    cause instanceof ProviderCleanupError &&
    typeof cause.diagnostics?.reason === "string"
      ? cause.diagnostics.reason
      : errorMessage(cause);
  return {
    reason,
    resources:
      cause instanceof AnalysisError && cause.cleanupResources.length > 0
        ? cause.cleanupResources
        : ["browser_transport"],
  };
};

/** A bounded passive browser observation failed at its CDP boundary. */
export class BrowserObservationError extends AnalysisError {
  readonly _tag = "BrowserObservationError";
  override readonly userCategory: "cancelled" | undefined;
  override readonly userMessage: string | undefined;
  /** Producer-supplied explanation; undefined selects the operation default. */
  readonly detail: string | undefined;
  readonly remediationAction: string | undefined;
  readonly deadlineRecoveryContext: string | undefined;
  /**
   * Bytes or counts measured before admission stopped. A lower bound, not
   * `limit.required_value`.
   */
  readonly reportedLimits: Readonly<Record<string, JsonValue>> | undefined;

  constructor(
    readonly operation: BrowserObservationOperation,
    readonly reason: BrowserObservationFailureReason,
    options?: ExclusiveLimitOrRemediation & {
      readonly detail?: string;
      readonly deadlineRecoveryContext?: string | undefined;
      readonly reportedLimits?: Readonly<Record<string, JsonValue>>;
    },
  ) {
    super(`Browser observation ${operation} failed: ${reason}`, options);
    this.detail = options?.detail;
    this.reportedLimits = options?.reportedLimits;
    this.userMessage =
      options?.detail ?? observationFailureMessage(operation, reason);
    this.remediationAction = options?.remediationAction;
    this.deadlineRecoveryContext = options?.deadlineRecoveryContext;
    this.markCleanupIncomplete(
      this.cleanup !== undefined || reason === "cleanup_failed",
    );
    this.setCleanupResources(
      this.cleanup?.resources ??
        (reason === "cleanup_failed" ? ["browser_transport"] : []),
    );
    this.userCategory =
      reason === "cancelled" ||
      options?.cause instanceof AnalysisCancelledError ||
      (options?.cause instanceof AnalysisError &&
        options.cause.userCategory === "cancelled")
        ? "cancelled"
        : undefined;
  }

  /**
   * Attribute this failure to the caller's operation without discarding
   * producer facts; the original cause keeps the primary failure chain intact.
   */
  forOperation(
    operation: BrowserObservationOperation,
  ): BrowserObservationError {
    if (operation === this.operation) return this;
    const recovery =
      this.limit !== undefined
        ? { limit: this.limit }
        : this.remediationAction === undefined
          ? {}
          : { remediationAction: this.remediationAction };
    return new BrowserObservationError(operation, this.reason, {
      cause: this.cause,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      ...recovery,
      deadlineRecoveryContext: this.deadlineRecoveryContext,
      ...(this.reportedLimits === undefined
        ? {}
        : { reportedLimits: this.reportedLimits }),
      cleanupPrimary: this.cleanupPrimary,
      diagnostics: this.diagnostics,
      capturedOutput: this.capturedOutput,
      cleanup: this.cleanup,
      partialObservation: this.partialObservation,
    });
  }
}

const observationFailureMessage = (
  operation: BrowserObservationOperation,
  reason: BrowserObservationFailureReason,
): string | undefined => {
  if (reason === "cancelled")
    return `${operation} was cancelled. Collected observations and cleanup status are reported when available.`;
  if (reason === "timeout")
    return `${operation} exceeded its execution deadline. Review the target's responsiveness and retained observations before retrying.`;
  if (reason === "endpoint_unreachable")
    return `${operation} could not reach the selected loopback debugging endpoint. Verify that the target process is running with debugging enabled and that the endpoint's port matches it, then retry.`;
  if (reason === "target_not_found")
    return `${operation} could not find the selected target at the debugging endpoint. Refresh target discovery for that endpoint and retry with a returned target ID.`;
  if (reason === "target_session_detached")
    return `${operation} lost its debugging session while the target may still exist. Refresh target discovery and attach to the selected target again.`;
  if (reason === "target_changed")
    return `${operation} could not retain a stable document because the target changed during observation. Retry after navigation settles; refresh target discovery if the selected page was replaced.`;
  if (reason === "service_worker_blocked")
    return `${operation} refused the selected page because it is controlled by or has a registered service worker while the service-worker policy is block. Set environment.service_workers to allow to permit observation, or remove the service worker registration through the browser.`;
  if (reason === "disconnected")
    return `${operation} lost its debugging connection. Verify that the target process is still running, refresh target discovery, and retry the observation.`;
  if (reason === "protocol_error")
    // Covers an unreadable endpoint reply and a failure inside REA's own
    // protocol handling, so it does not blame the endpoint.
    return `${operation} could not complete a debugging-protocol exchange. Review the reported details; repeating the unchanged request is not expected to succeed.`;
  return undefined;
};
