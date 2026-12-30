import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { z } from "zod";

import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import type { AnalysisErrorOptions } from "../domain/analysisErrorBase.js";
import {
  AnalysisArtifactChangedError,
  cancelledBy,
  AnalysisOutputError,
  AnalysisTimeoutError,
  unsupportedTarget,
} from "../domain/analysisErrorCore.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import { AbortedWait } from "../process/AbortablePromise.js";
import { Utf8NdjsonOversizeError } from "../process/Utf8NdjsonLineBuffer.js";
import type { ProviderStartupDeadline } from "../process/ProviderDeadline.js";
import type { ProviderFailureDialect } from "../providers/classifyProviderFailure.js";
import {
  BinaryNinjaBridgeProcessError,
  BinaryNinjaBridgeRequestError,
  type BinaryNinjaHeadlessBridgeProcess,
} from "./BinaryNinjaHeadlessBridgeProcess.js";
import { binaryNinjaRequestFailure } from "./BinaryNinjaHeadlessOperationRunner.js";
import { BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY } from "./BinaryNinjaHeadlessProviderCapabilities.js";

const PROVIDER_ID = BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY.id;
const STARTUP_TIMEOUT_SETTING = "REA_BINARY_NINJA_STARTUP_TIMEOUT_MS";
const RECOVERY =
  "Check BINARY_NINJA_INSTALL_DIR, REA_BINARY_NINJA_PYTHON and the Binary Ninja license, then retry; see docs/providers/binary-ninja-headless.md.";

interface StartupContext {
  readonly bridge: BinaryNinjaHeadlessBridgeProcess;
  readonly pythonPath: string;
}

const openFailure = (
  operation: string,
  target: BinaryTarget,
  cause: BinaryNinjaBridgeRequestError,
  context: AnalysisErrorOptions,
) => {
  if (cause.code === "digest_mismatch")
    return new AnalysisArtifactChangedError(
      operation,
      target.path,
      cause.message,
      { cause, diagnostics: cause.details, ...context },
    );
  if (
    cause.code === "view_type_mismatch" ||
    cause.code === "unsupported_format"
  )
    return unsupportedTarget(
      operation,
      target.path,
      target.format,
      cause.message,
      { cause, diagnostics: cause.details, ...context },
    );
  return new ProviderAdapterError(PROVIDER_ID, operation, {
    cause,
    ...context,
    userMessage: `${cause.message}. ${RECOVERY}`,
    diagnostics: {
      startup_operation: "open",
      bridge_code: cause.code,
      bridge_details: cause.details,
    },
  });
};

const processFailure = (
  operation: string,
  cause: BinaryNinjaBridgeProcessError,
  context: AnalysisErrorOptions,
  startup?: StartupContext,
) => {
  if (startup !== undefined && cause.stage !== "resource")
    return new ProviderAdapterError(PROVIDER_ID, operation, {
      cause,
      ...context,
      userMessage:
        cause.code === "import_failed"
          ? `The Binary Ninja Python API could not be imported by ${startup.pythonPath}: ${cause.message}. ${RECOVERY}`
          : cause.code === "initialization_failed"
            ? `Python imported the Binary Ninja API, but initialization failed. ${cause.message}. ${RECOVERY}`
            : `${cause.message}. ${RECOVERY}`,
      diagnostics: {
        startup_operation: cause.stage,
        ...(cause.code === undefined ? {} : { bridge_code: cause.code }),
      },
    });
  return new ProviderAdapterError(PROVIDER_ID, operation, {
    cause,
    ...context,
    userMessage: `${cause.message}. The owned Binary Ninja interpreter is restarted by the next request.`,
    diagnostics: { bridge_stage: cause.stage },
  });
};

export const binaryNinjaFailureDialect = (
  operation: string,
  target: BinaryTarget,
  options?: ExecutionOptions,
  deadline?: ProviderStartupDeadline,
  startup?: StartupContext,
): ProviderFailureDialect => {
  const capturedOutput = startup?.bridge.diagnostics();
  const startupContext = capturedOutput === undefined ? {} : { capturedOutput };
  return {
    providerId: PROVIDER_ID,
    operation,
    recognise: (cause) => {
      const diagnostic =
        cause instanceof BinaryNinjaBridgeProcessError
          ? cause.diagnostics
          : undefined;
      const context =
        diagnostic === undefined
          ? startupContext
          : { capturedOutput: diagnostic };
      if (deadline?.interruption === "timeout")
        return new AnalysisTimeoutError(operation, deadline.timeoutMs, {
          cause: cause instanceof AbortedWait ? cause.carried : cause,
          limit: analysisSettingLimit(
            "binary-ninja-headless.startup_timeout_ms",
            deadline.timeoutMs,
            undefined,
          ),
          ...context,
          userMessage:
            startup === undefined
              ? `Binary Ninja did not finish checking the open view within the ${String(deadline.timeoutMs)} ms readiness budget.`
              : `Binary Ninja did not finish importing its API, loading the target and completing analysis within ${String(deadline.timeoutMs)} ms.`,
          remediationAction: `Use update_analysis_settings with setting binary-ninja-headless.startup_timeout_ms and action set above ${String(deadline.timeoutMs)}, or increase ${STARTUP_TIMEOUT_SETTING} for the next CLI invocation. Retry the operation.`,
        });
      if (cause instanceof AbortedWait)
        return cancelledBy(operation, cause, context);
      if (deadline?.interruption === "cancelled")
        return cancelledBy(operation, deadline.signal, context);
      if (options?.signal?.aborted === true)
        return cancelledBy(operation, options.signal, context);
      const size =
        cause instanceof BinaryNinjaBridgeProcessError &&
        cause.stage === "resource"
          ? cause.cause
          : cause;
      if (size instanceof Utf8NdjsonOversizeError) {
        return parseLimitConstraint(operation, "transport", size, {
          legacyMaximumKey: "max_reply_bytes",
          reportedLimitContext: { bytes_at_least: size.observedBytes },
          ...context,
          retryable: false,
          limit: analysisSettingLimit(
            "binary-ninja-headless.max_reply_bytes",
            size.maximumBytes,
            undefined,
          ),
        });
      }
      if (cause instanceof BinaryNinjaBridgeRequestError) {
        if (startup === undefined)
          return binaryNinjaRequestFailure(operation, cause, options);
        return openFailure(operation, target, cause, context);
      }
      if (cause instanceof BinaryNinjaBridgeProcessError)
        return processFailure(operation, cause, context, startup);
      if (cause instanceof z.ZodError)
        return new AnalysisOutputError(
          operation,
          `Binary Ninja bridge returned malformed producer data: ${cause.issues
            .map((issue) => `${issue.path.join(".") || "$"}: ${issue.message}`)
            .join("; ")}`,
          { cause },
        );
      return undefined;
    },
    unclassified: (cause, details) =>
      new ProviderAdapterError(PROVIDER_ID, operation, {
        ...details,
        cause,
        ...startupContext,
        diagnostics: {
          ...(startup === undefined ? {} : { startup_operation: "start" }),
          reason: errorMessage(cause),
        },
      }),
  };
};
