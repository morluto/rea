import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { Deadline } from "../domain/deadline.js";
import { DEFAULT_NATIVE_UI_DEADLINE_MS } from "../domain/native/nativeDeadlines.js";
import { ExecFileOutputCancelledError } from "../process/ExecFileOutput.js";
import {
  AnalysisCleanupLease,
  ArtifactResourceScope,
} from "../resources/index.js";
import {
  requireWindowsNativeAuthority,
  WindowsNativeAuthorityUnavailableError,
  type WindowsNativeAuthority,
} from "../windows/WindowsNativeLoader.js";
import type { NativeUiHelperRuntime } from "./NativeUiHelperRuntime.js";
import type { NativeUiHelper } from "./NativeUiObservation.js";
import { NATIVE_UI_PROVIDER_IDENTITY } from "./NativeUiProviderIdentity.js";

const ERROR_OPERATION_ABORTED = 995;
const MAX_NATIVE_UI_TRANSACTION_MS = 60_000;

const isOperationAbortedError = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  "win32Code" in cause &&
  cause.win32Code === ERROR_OPERATION_ABORTED;

const resolveAuthority = (
  operation: string,
  provider?: () => WindowsNativeAuthority,
): WindowsNativeAuthority => {
  let authority: WindowsNativeAuthority;
  try {
    authority = (provider ?? requireWindowsNativeAuthority)();
  } catch (cause: unknown) {
    if (cause instanceof WindowsNativeAuthorityUnavailableError)
      throw new AnalysisCapabilityUnavailableError(
        NATIVE_UI_PROVIDER_IDENTITY.id,
        operation,
        cause.message,
        {
          cause,
          userMessage: cause.message,
          ...(cause.remediationAction === undefined
            ? {}
            : { remediationAction: cause.remediationAction }),
        },
      );
    throw cause;
  }
  if (authority.inspection.nativeUi !== true)
    throw new AnalysisCapabilityUnavailableError(
      NATIVE_UI_PROVIDER_IDENTITY.id,
      operation,
      "The loaded Windows native addon does not support native UI observation (UI Automation / WIC unavailable or older addon).",
      {
        userMessage:
          "Windows native UI observation is unavailable in the loaded Windows native controls.",
        remediationAction:
          "Install or build the matching Windows x64 REA native controls with nativeUi support on a host where UI Automation and WIC are available.",
      },
    );
  return authority;
};

/**
 * Own one Windows native addon UI session per observation/scenario, ensuring
 * cancellation interrupts in-flight UIA work and cleanup waits for settlement.
 */
export const createWindowsNativeUiHelperRuntime = (
  operation: "observe_native_ui" | "capture_native_ui_scenario",
  deadlineMs = DEFAULT_NATIVE_UI_DEADLINE_MS,
  getAuthority?: () => WindowsNativeAuthority,
): NativeUiHelperRuntime => {
  const deadline = Deadline.after(deadlineMs);
  const deadlineSignal = AbortSignal.timeout(deadlineMs);
  const operations = new ArtifactResourceScope();
  let authority: WindowsNativeAuthority | undefined;
  let session: unknown;

  const cancelActiveSession = (): void => {
    if (authority === undefined || session === undefined) return;
    try {
      authority.call("ui_session_cancel", [session]);
    } catch {
      // A closed or already-settled session has nothing left to cancel.
    }
  };

  const cleanupLease = new AnalysisCleanupLease(async () => {
    cancelActiveSession();
    await operations.close();
    if (authority !== undefined && session !== undefined) {
      authority.call("ui_session_close", [session]);
      session = undefined;
    }
  });

  const invoke: NativeUiHelper = (parameters, callerSignal) =>
    operations.run(async () => {
      const signal =
        callerSignal === undefined
          ? deadlineSignal
          : AbortSignal.any([callerSignal, deadlineSignal]);
      if (signal.aborted) throw new ExecFileOutputCancelledError(signal.reason);
      authority ??= resolveAuthority(operation, getAuthority);
      session ??= authority.call("ui_session_create", []);
      const remainingMs = Math.max(
        1,
        Math.min(MAX_NATIVE_UI_TRANSACTION_MS, deadline.remainingMs()),
      );
      const onAbort = () => cancelActiveSession();
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const result = authority.call("ui_observe", [
          session,
          { ...parameters, timeout_ms: remainingMs },
        ]);
        return await Promise.resolve(result);
      } catch (cause: unknown) {
        if (isOperationAbortedError(cause))
          throw new ExecFileOutputCancelledError(
            signal.aborted ? signal.reason : cause,
          );
        throw cause;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    });

  return {
    invoke,
    cleanupLease,
    signal: deadlineSignal,
    deadlineMs,
    close: () => cleanupLease.release(),
    resources: () =>
      session === undefined ? [] : ["windows-native-ui-session"],
  };
};
