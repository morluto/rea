import type { FileSnapshotPartialObservation } from "../domain/fileSnapshotObservation.js";
import {
  JADX_STARTUP_HANDSHAKE_MS,
  jadxOperationTimeoutGuidance,
} from "./JadxOperationTimeout.js";
import { JadxInterruption } from "./JadxInterruption.js";
import { z } from "zod";
import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
  AnalysisResourceConstraintError,
  AnalysisTimeoutError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { analysisErrorWithCleanupFailure } from "../domain/analysisErrorCleanup.js";
import type { AndroidRequest } from "../domain/android/androidAnalysis.js";
import {
  stableFileHashCause,
  StableFileHashFailure,
} from "../filesystem/StableFileHash.js";
import {
  RegularFileCancelled,
  RegularFileCleanupFailure,
  regularFileCancellation,
} from "../filesystem/OwnedRegularFile.js";
import { androidSnapshotCopy } from "./AndroidTargetSnapshot.js";
import type { JadxSession } from "./JadxSession.js";
import type { JadxMcpTransport } from "./JadxMcpTransport.js";
import type { OwnedMcpTransportFailure } from "../process/OwnedMcpStdioTransport.js";
import { jadxHeapExhausted } from "./JadxProtocol.js";
import { JADX_HEAP_REMEDIATION } from "./JadxRelease.js";
import { errorMessage } from "../kernel/errorMessage.js";

interface FailureContext {
  readonly cause: unknown;
  readonly request: AndroidRequest;
  readonly timeout: AbortSignal;
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
  readonly session: JadxSession | undefined;
}

type DiagnosticFailure = {
  readonly operation: string;
  readonly cause: unknown;
  readonly transport: JadxMcpTransport | undefined;
} & (
  | { readonly kind: "startup"; readonly command: string }
  | { readonly kind: "execution" }
  | { readonly kind: "output"; readonly reason: string }
  | {
      readonly kind: "output_limit";
      readonly limit: Extract<
        OwnedMcpTransportFailure,
        { readonly kind: "output_limit" }
      >;
    }
  | { readonly kind: "cancelled" }
  | { readonly kind: "timeout"; readonly timeoutMs: number }
);

export const captureJadxFailure = (
  context: FailureContext,
): (() => AnalysisError) => {
  const observed = observeJadxFailure(context);
  const partial = context.session?.partialObservation();
  let projected: AnalysisError | undefined;
  return () => {
    if (projected === undefined) {
      projected =
        observed instanceof AnalysisError
          ? observed
          : presentDiagnosticFailure(observed);
      if (partial !== undefined) projected.retainPartialObservation(partial);
    }
    return projected;
  };
};

const observeJadxFailure = (
  context: FailureContext,
): AnalysisError | DiagnosticFailure => {
  const { cause, request, timeout, timeoutMs, signal, session } = context;
  const transport = session?.transport;
  const observed = transport?.observedFailure();
  const diagnostic = {
    operation: request.operation,
    transport,
    cause,
  };
  const physicalFailure = (failureCause: unknown): DiagnosticFailure =>
    session !== undefined && !session.initialized()
      ? {
          ...diagnostic,
          cause: failureCause,
          kind: "startup",
          command: session.transport.options.command,
        }
      : { ...diagnostic, cause: failureCause, kind: "execution" };
  const interruptionFailure = (reason: unknown): DiagnosticFailure => {
    if (timeout.aborted && reason === timeout.reason)
      return {
        ...diagnostic,
        cause: reason,
        kind: "timeout",
        timeoutMs,
      };
    if (signal?.aborted === true && reason === signal.reason)
      return { ...diagnostic, cause: reason, kind: "cancelled" };
    return physicalFailure(reason);
  };
  if (observed?.kind === "interrupted" && cause === observed.reason)
    return interruptionFailure(observed.reason);
  if (cause instanceof JadxInterruption && observed === undefined)
    return interruptionFailure(cause.reason);
  const cancellation = regularFileCancellation(cause);
  const cancellationError =
    cancellation === undefined
      ? undefined
      : timeout.aborted && cancellation.reason === timeout.reason
        ? new AnalysisTimeoutError(request.operation, timeoutMs, {
            cause: cancellation.reason,
            ...jadxOperationTimeoutGuidance(timeoutMs),
          })
        : cancelledBy(request.operation, carriedReason(cancellation.reason));
  if (cause instanceof RegularFileCleanupFailure) {
    const reason = errorMessage(cause.cleanupCause);
    const closeFailures = snapshotCloseFailures(cause);
    const descriptorPaths = [
      ...new Set(closeFailures.map((failure) => failure.path)),
    ];
    const completed = completedSnapshotCopy(cause);
    const nestedCancellation = nestedFileCancellation(cause);
    const nestedCancellationError =
      nestedCancellation === undefined
        ? undefined
        : timeout.aborted && nestedCancellation.reason === timeout.reason
          ? new AnalysisTimeoutError(request.operation, timeoutMs, {
              cause: nestedCancellation.reason,
              ...jadxOperationTimeoutGuidance(timeoutMs),
            })
          : cancelledBy(
              request.operation,
              carriedReason(nestedCancellation.reason),
            );
    const snapshotObservation =
      completed === undefined
        ? undefined
        : {
            kind: "file-snapshot-hash" as const,
            path: completed.snapshotPath,
            sha256: completed.sha256,
            bytes: completed.bytes,
          };
    if (completed !== undefined && nestedCancellationError === undefined)
      return new ProviderCleanupError(
        "jadx",
        descriptorPaths,
        {
          reason,
          snapshot_copy: "completed",
          source_path: completed.sourcePath,
          snapshot_sha256: completed.sha256,
          snapshot_bytes: completed.bytes,
        },
        {
          operation: request.operation,
          cause,
          ...(snapshotObservation === undefined
            ? {}
            : { partialObservation: snapshotObservation }),
        },
      );
    const primaryCause = nestedOperationCause(cause);
    const primary =
      nestedCancellationError ??
      (primaryCause instanceof AnalysisError
        ? primaryCause
        : new ProviderAdapterError("jadx", request.operation, {
            cause: primaryCause,
            userMessage: errorMessage(primaryCause),
          }));
    const cleanup = new ProviderCleanupError(
      "jadx",
      descriptorPaths,
      {
        reason,
        ...(completed === undefined
          ? {}
          : {
              snapshot_copy: "completed" as const,
              source_path: completed.sourcePath,
              snapshot_sha256: completed.sha256,
              snapshot_bytes: completed.bytes,
            }),
      },
      { operation: request.operation, cause },
    );
    const composed = analysisErrorWithCleanupFailure(
      primary,
      cleanup,
      request.operation,
    );
    if (snapshotObservation !== undefined)
      composed.retainPartialObservation(snapshotObservation);
    return composed;
  }
  if (cancellationError !== undefined) {
    const completed = completedSnapshotCopy(cause);
    if (completed !== undefined) {
      cancellationError.retainPartialObservation({
        kind: "file-snapshot-hash",
        path: completed.snapshotPath,
        sha256: completed.sha256,
        bytes: completed.bytes,
      } satisfies FileSnapshotPartialObservation);
      cancellationError.retainDiagnostics({
        snapshot_copy: "completed",
        source_path: completed.sourcePath,
        snapshot_sha256: completed.sha256,
        snapshot_bytes: completed.bytes,
      });
    }
    return cancellationError;
  }
  if (cause instanceof StableFileHashFailure)
    return new ProviderAdapterError("jadx", request.operation, {
      cause: cause.cause,
      userMessage: cause.message,
    });
  if (cause instanceof AnalysisError) return cause;
  if (cause instanceof z.ZodError)
    return {
      ...diagnostic,
      kind: "output",
      reason: "JADX response violated the pinned upstream protocol",
    };
  if (observed?.kind === "output_limit")
    return {
      ...diagnostic,
      cause: observed.cause,
      kind: "output_limit",
      limit: observed,
    };
  if (observed?.kind === "protocol")
    return {
      ...diagnostic,
      cause: observed.cause,
      kind: "output",
      reason: observed.cause.message,
    };
  if (observed?.kind === "process") return physicalFailure(observed.cause);
  if (observed?.kind === "exit") return physicalFailure(cause);
  if (observed?.kind === "interrupted")
    return interruptionFailure(observed.reason);
  if (signal?.aborted === true)
    return { ...diagnostic, cause: signal.reason, kind: "cancelled" };
  if (timeout.aborted)
    return { ...diagnostic, cause: timeout.reason, kind: "timeout", timeoutMs };
  return physicalFailure(
    cause instanceof JadxInterruption ? cause.reason : cause,
  );
};

const completedSnapshotCopy = (
  cause: unknown,
): ReturnType<typeof androidSnapshotCopy> => {
  if (cause instanceof RegularFileCancelled)
    return androidSnapshotCopy(cause.outcome.value);
  if (!(cause instanceof RegularFileCleanupFailure)) return undefined;
  if (cause.outcome.kind === "completed")
    return androidSnapshotCopy(cause.outcome.value);
  return completedSnapshotCopy(cause.outcome.cause);
};

const snapshotCloseFailures = (
  cause: RegularFileCleanupFailure,
): readonly RegularFileCleanupFailure[] => {
  const failures = [cause];
  if (
    cause.outcome.kind === "failed" &&
    cause.outcome.cause instanceof RegularFileCleanupFailure
  )
    failures.push(...snapshotCloseFailures(cause.outcome.cause));
  return failures;
};

const nestedFileCancellation = (
  cause: unknown,
): { readonly reason: unknown } | undefined => {
  const direct = regularFileCancellation(cause);
  if (direct !== undefined) return direct;
  if (
    cause instanceof RegularFileCleanupFailure &&
    cause.outcome.kind === "failed"
  )
    return nestedFileCancellation(cause.outcome.cause);
  return undefined;
};

const nestedOperationCause = (cause: unknown): unknown => {
  if (
    cause instanceof RegularFileCleanupFailure &&
    cause.outcome.kind === "failed"
  )
    return nestedOperationCause(stableFileHashCause(cause.outcome.cause));
  return stableFileHashCause(cause);
};

const presentDiagnosticFailure = (
  failure: DiagnosticFailure,
): AnalysisError => {
  const output = failure.transport?.diagnostics();
  const captured = output === undefined ? {} : { capturedOutput: output };
  const options = { cause: failure.cause, ...captured };
  if (failure.kind === "cancelled")
    return cancelledBy(
      failure.operation,
      carriedReason(failure.cause),
      captured,
    );
  if (failure.kind === "timeout")
    return new AnalysisTimeoutError(failure.operation, failure.timeoutMs, {
      ...options,
      ...jadxOperationTimeoutGuidance(failure.timeoutMs),
    });
  if (failure.kind === "output")
    return new AnalysisOutputError(failure.operation, failure.reason, options);
  if (failure.kind === "output_limit") {
    const { scope, ceiling } = failure.limit;
    return new AnalysisResourceConstraintError(
      failure.operation,
      "transport",
      `${failure.limit.cause.message}; no partial Evidence was returned.`,
      {
        [scope === "frame" ? "max_response_bytes" : "max_operation_bytes"]:
          ceiling.limit,
      },
      {
        ...options,
        retryable: false,
        fixedAllowance: ceiling,
      },
    );
  }
  if (failure.kind === "startup") {
    if (jadxHeapExhausted(output?.stderr ?? ""))
      return new AnalysisResourceConstraintError(
        failure.operation,
        "memory",
        "The JADX worker JVM ran out of heap before REA's Android bridge answered",
        { observed_max_heap_bytes: null },
        {
          ...options,
          retryable: false,
          remediationAction: JADX_HEAP_REMEDIATION,
        },
      );
    if (
      failure.cause instanceof SdkError &&
      failure.cause.code === SdkErrorCode.RequestTimeout
    ) {
      const reason = `The JADX bridge did not complete its startup handshake within ${String(JADX_STARTUP_HANDSHAKE_MS)} ms. No Android analysis tool call was sent.`;
      return new AnalysisCapabilityUnavailableError(
        "jadx",
        failure.operation,
        reason,
        {
          ...options,
          diagnostics: {
            phase: "startup_handshake",
            timeout_ms: JADX_STARTUP_HANDSHAKE_MS,
          },
          userMessage: reason,
          remediationAction:
            "Check the retained Java launcher output. On Windows, check whether Java stalled opening the copied engine.jar during initialization. Changing jadx.operation_timeout_ms does not extend this handshake.",
        },
      );
    }
    const reason = `Java could not start REA's Android bridge using ${failure.command}: ${errorMessage(failure.cause)}. ${output === undefined || output.stderr.length === 0 ? "No launcher stderr was observed." : "Review the retained launcher diagnostics."}${output?.truncated === true ? " Diagnostics are incomplete." : ""} Review the selected Java/JADX configuration; for a JVM memory limit, review REA_JADX_HEAP_MIB and inherited JVM options such as JAVA_TOOL_OPTIONS.`;
    return new AnalysisCapabilityUnavailableError(
      "jadx",
      failure.operation,
      reason,
      {
        ...options,
        userMessage: reason,
      },
    );
  }
  return new ProviderAdapterError("jadx", failure.operation, {
    ...options,
    diagnostics: {
      reason: errorMessage(failure.cause),
    },
  });
};
