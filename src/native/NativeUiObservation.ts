import { waitForAbortableDelay } from "../process/ProviderDeadline.js";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { NativeUiToolName } from "../contracts/native/nativeToolContracts.js";
import {
  isMachOFormat,
  isPeFormat,
  type BinaryTarget,
} from "../domain/binaryTargetTypes.js";
import {
  DEFAULT_NATIVE_UI_DEADLINE_MS,
  NATIVE_UI_WAIT_STEP_MAX_MS,
} from "../domain/native/nativeDeadlines.js";
import {
  nativeUiObservationInputSchema,
  nativeUiScenarioInputSchema,
  nativeUiSnapshotSchema,
  nativeUiResultSchema,
} from "../domain/native/nativeUiObservation.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { ExecFileOutputCancelledError } from "../process/ExecFileOutput.js";
import { NativeUiCleanupError } from "./NativeUiCleanupError.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  createNativeUiHelperRuntime,
  type NativeUiHelperRuntime,
} from "./NativeUiHelperRuntime.js";
import { createWindowsNativeUiHelperRuntime } from "./NativeWindowsUiHelperRuntime.js";
import { NATIVE_UI_PROVIDER_IDENTITY } from "./NativeUiProviderIdentity.js";
import {
  NATIVE_UI_OUTPUT_BUDGET_BYTES,
  NATIVE_UI_OUTPUT_WEIGHT,
} from "./NativeUiOutputBudget.js";
import { NativeUiInterruptionControl } from "./NativeUiInterruptionControl.js";
import { errorMessage } from "../kernel/errorMessage.js";

const helper = fileURLToPath(
  new URL("../../bridge/native/ReaNativeUI.swift", import.meta.url),
);
const passiveInputSchema = nativeUiObservationInputSchema.transform(
  (input) => ({ ...input, steps: [] }),
);
type NativeUiInput =
  | z.output<typeof passiveInputSchema>
  | z.output<typeof nativeUiScenarioInputSchema>;
const responseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), result: nativeUiSnapshotSchema }),
  z.strictObject({
    ok: z.literal(false),
    code: z.string(),
    message: z.string(),
    partial: nativeUiSnapshotSchema.optional(),
  }),
]);
const initialSelectionFields = new Map<string, "pid" | "window_id">([
  ["pid-not-application", "pid"],
  ["target-mismatch", "pid"],
  ["window-mismatch", "window_id"],
  ["ambiguous-window", "window_id"],
]);
/** Narrow process seam preserves the native helper's OS and target failures. */
export type NativeUiHelper = (
  parameters: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
) => Promise<unknown>;

type NativeUiBackend = "macos" | "windows";

const resolveNativeUiBackend = (
  target: BinaryTarget,
  operation: NativeUiToolName,
  platform?: NodeJS.Platform,
): Result<NativeUiBackend, AnalysisError> => {
  if (platform !== undefined && platform !== "darwin" && platform !== "win32")
    return err(
      new AnalysisCapabilityUnavailableError(
        NATIVE_UI_PROVIDER_IDENTITY.id,
        operation,
        "Native UI observation requires macOS or Windows",
      ),
    );
  if (platform === "darwin") {
    if (target.kind !== "executable" || !isMachOFormat(target.format))
      return err(
        new AnalysisCapabilityUnavailableError(
          NATIVE_UI_PROVIDER_IDENTITY.id,
          operation,
          "Native UI observation on macOS requires an active Mach-O executable or app target",
        ),
      );
    return ok("macos");
  }
  if (platform === "win32") {
    if (target.kind !== "executable" || !isPeFormat(target.format))
      return err(
        new AnalysisCapabilityUnavailableError(
          NATIVE_UI_PROVIDER_IDENTITY.id,
          operation,
          "Native UI observation on Windows requires an active PE executable target",
        ),
      );
    return ok("windows");
  }
  if (target.kind === "executable" && isMachOFormat(target.format))
    return ok("macos");
  if (target.kind === "executable" && isPeFormat(target.format))
    return ok("windows");
  return err(
    new AnalysisCapabilityUnavailableError(
      NATIVE_UI_PROVIDER_IDENTITY.id,
      operation,
      "Native UI observation requires an active Mach-O (macOS) or PE (Windows) executable target",
    ),
  );
};

const nativeUiLimitations = (
  backend: NativeUiBackend,
  deadlineMs: number,
): readonly string[] => {
  const shared = [
    "Only the explicitly selected already-running process/window is admitted. REA starts no target process and does not change permissions, foreground applications, or restore application data.",
    backend === "windows"
      ? "Click uses UI Automation Invoke/Toggle/SelectionItem/ExpandCollapse patterns; scroll uses Scroll/RangeValue patterns; key-entry uses Value.SetValue. Unsupported elements fail without global event injection."
      : "Click uses AXPress; scroll uses AXIncrement/AXDecrement; key-entry sets the selected element's AXValue. Unsupported elements fail without global event fallback.",
    "Each completed action is followed immediately by capture; delayed UI changes require explicit wait steps. A failed after-capture can follow a completed action, so failure does not prove absence of application effects.",
    "Scenarios can change app data, cause app network activity and persist changes. The caller explicitly chooses leave-as-is; automatic restoration is unsupported.",
    backend === "windows"
      ? `Window binding verifies exact PID, process creation time, executable file identity/SHA-256 and top-level HWND ownership for UI Automation and PrintWindow capture. Minimized or unpainted off-screen windows report a capture gap instead of an empty image. Accessibility paths can change as the UI changes; stale paths fail. Screenshots are scaled to at most 2048 pixels; scenario output is budgeted at 64 MiB. Execution uses the selected native_ui_deadline_ms of ${String(deadlineMs)} ms (omitted means ${String(DEFAULT_NATIVE_UI_DEADLINE_MS)}). One wait step stays capped at ${String(NATIVE_UI_WAIT_STEP_MAX_MS)} ms and that cap has no runtime override.`
      : `Window matching uses exact PID and window ID for screenshots and unique accessibility geometry. Accessibility paths can change as the UI changes; stale or ambiguous paths fail. Screenshots are scaled to at most 2048 pixels; scenario output is budgeted at 64 MiB. Execution uses the selected native_ui_deadline_ms of ${String(deadlineMs)} ms (omitted means ${String(DEFAULT_NATIVE_UI_DEADLINE_MS)}). One wait step stays capped at ${String(NATIVE_UI_WAIT_STEP_MAX_MS)} ms and that cap has no runtime override.`,
  ];
  return shared;
};

/** Capture a selected existing app window and run explicitly selected scenarios. */
export const observeNativeUi = async (
  target: BinaryTarget,
  operation: NativeUiToolName,
  parameters: unknown,
  options: {
    environment: Readonly<NodeJS.ProcessEnv>;
    platform?: NodeJS.Platform;
    signal?: AbortSignal | undefined;
    invoke?: NativeUiHelper;
    runtime?: NativeUiHelperRuntime;
    interruption?: NativeUiInterruptionControl;
  },
): Promise<Result<z.infer<typeof nativeUiResultSchema>, AnalysisError>> => {
  const parsed = (
    operation === "observe_native_ui"
      ? passiveInputSchema
      : nativeUiScenarioInputSchema
  ).safeParse(parameters);
  if (!parsed.success)
    return err(new AnalysisInputError(operation, { cause: parsed.error }));
  const backend = resolveNativeUiBackend(target, operation, options.platform);
  if (!backend.ok) return backend;
  const runtime =
    options.runtime ??
    (backend.value === "windows"
      ? createWindowsNativeUiHelperRuntime(
          operation,
          options.environment,
          parsed.data.native_ui_deadline_ms,
        )
      : createNativeUiHelperRuntime(
          options.environment,
          parsed.data.native_ui_deadline_ms,
        ));
  const interruption =
    options.interruption ??
    new NativeUiInterruptionControl(
      options.signal,
      runtime.signal,
      runtime.deadlineMs,
    );
  const ownsInterruption = options.interruption === undefined;
  let result: Result<z.infer<typeof nativeUiResultSchema>, AnalysisError>;
  try {
    try {
      result = await observeWithHelper(
        target,
        operation,
        backend.value,
        parsed.data,
        {
          interruption,
          invoke: options.invoke ?? runtime.invoke,
        },
      );
    } catch (cause: unknown) {
      result = err(
        cause instanceof AnalysisError
          ? cause
          : new ProviderAdapterError(
              NATIVE_UI_PROVIDER_IDENTITY.id,
              operation,
              { cause },
            ),
      );
    }
    if (options.runtime === undefined) {
      try {
        await runtime.close();
      } catch (cause: unknown) {
        result = finishNativeUiObservation(result, operation, interruption);
        const cleanup = new NativeUiCleanupError(
          [{ runtime, cause }],
          operation,
          result.ok ? result.value : undefined,
        );
        return result.ok
          ? err(cleanup)
          : err(
              analysisErrorWithCleanupDependencies(
                result.error,
                cleanup,
                operation,
              ),
            );
      }
    }
    return finishNativeUiObservation(result, operation, interruption);
  } finally {
    if (ownsInterruption) interruption.dispose();
  }
};

const observeWithHelper = async (
  target: BinaryTarget,
  operation: NativeUiToolName,
  backend: NativeUiBackend,
  input: NativeUiInput,
  options: {
    interruption: NativeUiInterruptionControl;
    invoke: NativeUiHelper;
  },
): Promise<Result<z.infer<typeof nativeUiResultSchema>, AnalysisError>> => {
  if (!input.screenshot && !input.accessibility)
    return err(
      new AnalysisInputError(
        operation,
        {
          userMessage:
            "Enable screenshot or accessibility capture; both cannot be disabled.",
          remediationAction:
            "Set screenshot or accessibility to true, then retry.",
        },
        [
          {
            path: ["screenshot"],
            reason: "invalid_value",
            message: "Enable screenshot or accessibility capture",
          },
          {
            path: ["accessibility"],
            reason: "invalid_value",
            message: "Enable screenshot or accessibility capture",
          },
        ],
      ),
    );
  const steps = input.steps;
  const interruption = options.interruption;
  const signal = interruption.signal;
  const invoke = options.invoke;
  type Snapshot = z.infer<typeof nativeUiSnapshotSchema>;
  type TakeFailure = {
    readonly error: AnalysisError;
    readonly partial?: Snapshot;
  };
  let launchTime: number | undefined;
  let outputBytes = 0;
  const acceptPartialSnapshot = (
    candidate: Snapshot | undefined,
  ): Snapshot | undefined => {
    if (candidate === undefined) return undefined;
    if (
      candidate.window.pid !== input.pid ||
      candidate.window.window_id !== input.window_id ||
      candidate.window.executable !== target.path ||
      (launchTime !== undefined && candidate.window.launch_time !== launchTime)
    )
      return undefined;
    const candidateBytes =
      NATIVE_UI_OUTPUT_WEIGHT * Buffer.byteLength(JSON.stringify(candidate));
    if (outputBytes + candidateBytes > NATIVE_UI_OUTPUT_BUDGET_BYTES)
      return undefined;
    outputBytes += candidateBytes;
    launchTime ??= candidate.window.launch_time;
    return candidate;
  };
  const take = async (
    action?: unknown,
  ): Promise<Result<Snapshot, TakeFailure>> => {
    const interrupted = interruption.error(operation);
    if (interrupted !== undefined) return err({ error: interrupted });
    try {
      const response = responseSchema.parse(
        await invoke(
          {
            pid: input.pid,
            window_id: input.window_id,
            executable: target.path,
            sha256: target.sha256,
            ...(launchTime === undefined ? {} : { launch_time: launchTime }),
            screenshot: input.screenshot,
            accessibility: input.accessibility,
            max_nodes: input.max_nodes,
            ...(action === undefined ? {} : { action }),
          },
          signal,
        ),
      );
      if (!response.ok) {
        const partial = acceptPartialSnapshot(response.partial);
        const withPartial = (error: AnalysisError): TakeFailure =>
          partial === undefined ? { error } : { error, partial };
        if (response.code === "timeout")
          return err(withPartial(interruption.deadlineFailure(operation)));
        if (response.code === "output-budget-exceeded")
          return err(
            withPartial(
              new AnalysisCapabilityUnavailableError(
                NATIVE_UI_PROVIDER_IDENTITY.id,
                operation,
                `Scenario captures exceeded the fixed 64 MiB output budget (${String(NATIVE_UI_OUTPUT_BUDGET_BYTES)} bytes). This release has no runtime override. native_ui_deadline_ms does not raise it.`,
                {
                  userMessage: `Scenario captures exceeded the fixed 64 MiB output budget (${String(NATIVE_UI_OUTPUT_BUDGET_BYTES)} bytes). This release has no runtime override.`,
                  remediationAction: `The scenario output allowance is ${String(NATIVE_UI_OUTPUT_BUDGET_BYTES)} bytes. This release has no runtime override. Waiting, additional host memory, and native_ui_deadline_ms do not raise it. Repeating the unchanged request fails the same way.`,
                },
              ),
            ),
          );
        const field = initialSelectionFields.get(response.code);
        if (launchTime === undefined && field !== undefined)
          return err(
            withPartial(
              new AnalysisInputError(
                operation,
                { userMessage: response.message },
                [
                  {
                    path: [field],
                    reason: "invalid_value",
                    message: `${response.code}: ${response.message}`,
                  },
                ],
              ),
            ),
          );
        return err(
          withPartial(
            new AnalysisCapabilityUnavailableError(
              NATIVE_UI_PROVIDER_IDENTITY.id,
              operation,
              `${response.code}: ${response.message}`,
              { userMessage: response.message },
            ),
          ),
        );
      }
      if (
        response.result.window.pid !== input.pid ||
        response.result.window.window_id !== input.window_id ||
        response.result.window.executable !== target.path ||
        (launchTime !== undefined &&
          response.result.window.launch_time !== launchTime)
      )
        return err({
          error: new AnalysisCapabilityUnavailableError(
            NATIVE_UI_PROVIDER_IDENTITY.id,
            operation,
            "Native helper returned a different target process or window",
          ),
        });
      launchTime = response.result.window.launch_time;
      outputBytes +=
        NATIVE_UI_OUTPUT_WEIGHT *
        Buffer.byteLength(JSON.stringify(response.result));
      if (outputBytes > NATIVE_UI_OUTPUT_BUDGET_BYTES)
        return err({
          error: new AnalysisCapabilityUnavailableError(
            NATIVE_UI_PROVIDER_IDENTITY.id,
            operation,
            `Scenario captures exceeded the fixed 64 MiB output budget (${String(NATIVE_UI_OUTPUT_BUDGET_BYTES)} bytes). This release has no runtime override. native_ui_deadline_ms does not raise it.`,
            {
              userMessage: `Scenario captures exceeded the fixed 64 MiB output budget (${String(NATIVE_UI_OUTPUT_BUDGET_BYTES)} bytes). This release has no runtime override.`,
              remediationAction: `The scenario output allowance is ${String(NATIVE_UI_OUTPUT_BUDGET_BYTES)} bytes. This release has no runtime override. Waiting, additional host memory, and native_ui_deadline_ms do not raise it. Repeating the unchanged request fails the same way.`,
            },
          ),
        });
      return ok(response.result);
    } catch (cause: unknown) {
      if (cause instanceof AnalysisError) return err({ error: cause });
      if (
        cause instanceof Error &&
        "code" in cause &&
        cause.code === "ETIMEDOUT"
      )
        return err({ error: interruption.deadlineFailure(operation) });
      return err({
        error:
          cause instanceof ExecFileOutputCancelledError
            ? ((signal.aborted && cause.cause === signal.reason
                ? interruption.error(operation)
                : undefined) ??
              cancelledBy(operation, carriedReason(cause.cause)))
            : new ProviderAdapterError(
                NATIVE_UI_PROVIDER_IDENTITY.id,
                operation,
                {
                  cause,
                  diagnostics: {
                    helper_path:
                      backend === "windows"
                        ? "native/windows/build/rea-windows-x64.node"
                        : helper,
                    reason: errorMessage(cause),
                    remediation:
                      backend === "windows"
                        ? "Windows native UI observation failed, timed out, or returned malformed capture data; verify bundled Windows native controls, UI Automation availability, and matching target privileges"
                        : "Native helper failed, timed out, or returned malformed capture data; install compatible Xcode command-line tools and inspect local OS permissions",
                  },
                },
              ),
      });
    }
  };
  const initial = await take();
  if (!initial.ok) {
    if (initial.error.partial !== undefined) {
      const partialReport = nativeUiResultSchema.parse({
        target_sha256: target.sha256,
        initial: initial.error.partial,
        steps: [],
        restore: "leave-as-is",
        limitations: nativeUiLimitations(backend, interruption.deadlineMs),
      });
      return err(initial.error.error.retainPartialObservation(partialReport));
    }
    return err(initial.error.error);
  }
  const results: z.infer<typeof nativeUiResultSchema>["steps"] = [];
  let before = initial.value;
  let terminalFailure: AnalysisError | undefined;
  for (const [index, step] of steps.entries()) {
    if (step.kind === "wait")
      await waitForAbortableDelay(step.milliseconds, signal);
    const after = await take(step.kind === "wait" ? undefined : step);
    if (!after.ok) {
      terminalFailure = after.error.error;
      results.push({
        index,
        kind: step.kind,
        before,
        after: after.error.partial ?? null,
        outcome:
          terminalFailure._tag === "AnalysisCancelledError"
            ? "cancelled"
            : "failed",
        reason: terminalFailure.message,
      });
      break;
    }
    results.push({
      index,
      kind: step.kind,
      before,
      after: after.value,
      outcome: "completed",
      reason: null,
    });
    before = after.value;
  }
  const report = nativeUiResultSchema.parse({
    target_sha256: target.sha256,
    initial: initial.value,
    steps: results,
    restore: "leave-as-is",
    limitations: nativeUiLimitations(backend, interruption.deadlineMs),
  });
  return terminalFailure === undefined
    ? finishNativeUiObservation(ok(report), operation, interruption)
    : err(terminalFailure.retainPartialObservation(report));
};

/** A validated report survives cancellation observed at its finalization boundary. */
export const finishNativeUiObservation = (
  result: Result<z.infer<typeof nativeUiResultSchema>, AnalysisError>,
  operation: string,
  interruption: NativeUiInterruptionControl,
): Result<z.infer<typeof nativeUiResultSchema>, AnalysisError> => {
  if (!result.ok) return result;
  const error = interruption.error(operation, result.value);
  return error === undefined ? result : err(error);
};
