import { fileURLToPath } from "node:url";

import type { NativeUiToolName } from "../contracts/native/nativeToolContracts.js";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { Deadline } from "../domain/deadline.js";
import { DEFAULT_NATIVE_UI_DEADLINE_MS } from "../domain/native/nativeDeadlines.js";
import { malformedInput } from "../domain/parseFailure.js";
import { javaScriptRuntime } from "../domain/runtimeVersion.js";
import { safeParseJson } from "../domain/safeJson.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { ExecFileOutputCancelledError } from "../process/ExecFileOutput.js";
import { javaScriptWorkerMemoryLimitBytes } from "../process/JavaScriptWorkerMemoryLimit.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import {
  AnalysisCleanupLease,
  ArtifactResourceScope,
} from "../resources/index.js";
import {
  requireWindowsNativeAuthority,
  WindowsNativeAuthorityUnavailableError,
  type WindowsNativeAuthority,
} from "../windows/WindowsNativeLoader.js";
import {
  WindowsOwnedProcess,
  type WindowsJobCleanupResult,
} from "../windows/WindowsOwnedProcess.js";
import type { NativeUiHelperRuntime } from "./NativeUiHelperRuntime.js";
import type { NativeUiHelper } from "./NativeUiObservation.js";
import { NATIVE_UI_OUTPUT_BUDGET_BYTES } from "./NativeUiOutputBudget.js";
import { NATIVE_UI_PROVIDER_IDENTITY } from "./NativeUiProviderIdentity.js";

const MAX_NATIVE_UI_TRANSACTION_MS = 60_000;
const MAX_WORKER_STDERR_BYTES = 64 * 1024;
const WORKER_HEAP_BUDGET_MIB = 256;
const WORKER_SCRIPT = fileURLToPath(
  new URL("../../scripts/windows-native-ui-worker.mjs", import.meta.url),
);
const PACKAGED_ADDON_PATH = fileURLToPath(
  new URL("../../native/windows/build/rea-windows-x64.node", import.meta.url),
);

class WindowsNativeUiWorkerError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WindowsNativeUiWorkerError";
  }
}

/** Narrow process-owned worker seam so hung PrintWindow/UIA calls are killable via Job Object. */
export interface OwnedWindowsUiWorker {
  readonly resourceId: string;
  readonly result: Promise<{
    readonly stdout: string;
    readonly stderr: string;
    readonly exitCode: number | null;
  }>;
  cleanup(): Promise<WindowsJobCleanupResult>;
}

export type WindowsUiWorkerLauncher = (
  payload: Readonly<{
    addonPath: string;
    request: Readonly<Record<string, unknown>>;
  }>,
  authority: WindowsNativeAuthority,
  environment: Readonly<NodeJS.ProcessEnv>,
) => OwnedWindowsUiWorker;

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
  if (authority.inspection.protocolStdin !== true)
    throw new AnalysisCapabilityUnavailableError(
      NATIVE_UI_PROVIDER_IDENTITY.id,
      operation,
      "The loaded Windows native addon does not support protocolStdin required for isolated UI worker execution.",
      {
        userMessage:
          "Windows native UI observation requires protocolStdin support in the bundled Windows native controls.",
        remediationAction:
          "Install or build the matching current Windows x64 REA native controls.",
      },
    );
  if (
    javaScriptWorkerMemoryLimitBytes(WORKER_HEAP_BUDGET_MIB) !== null &&
    authority.inspection.jobMemoryLimit !== true
  )
    throw new AnalysisCapabilityUnavailableError(
      NATIVE_UI_PROVIDER_IDENTITY.id,
      operation,
      "The loaded Windows native addon does not support jobMemoryLimit required to bound isolated UI worker execution under Bun.",
      {
        userMessage:
          "Windows native UI observation requires jobMemoryLimit support in the bundled Windows native controls on this runtime.",
        remediationAction:
          "Install or build the matching current Windows x64 REA native controls.",
      },
    );
  return authority;
};

const launchOwnedWindowsUiWorker: WindowsUiWorkerLauncher = (
  payload,
  authority,
  environment,
) => {
  const workerEnvironment: NodeJS.ProcessEnv = { ...environment };
  delete workerEnvironment.NODE_OPTIONS;
  const memoryLimitBytes = javaScriptWorkerMemoryLimitBytes(
    WORKER_HEAP_BUDGET_MIB,
  );
  const workerArgs =
    javaScriptRuntime(process.versions).id === "node"
      ? [
          `--max-old-space-size=${String(WORKER_HEAP_BUDGET_MIB)}`,
          WORKER_SCRIPT,
        ]
      : [WORKER_SCRIPT];
  const child = new WindowsOwnedProcess(
    process.execPath,
    workerArgs,
    undefined,
    workerEnvironment,
    false,
    {
      protocolStdin: true,
      authority,
      ...(memoryLimitBytes === null ? {} : { memoryLimitBytes }),
    },
  );
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let outputOverflow = false;

  const result = new Promise<{
    readonly stdout: string;
    readonly stderr: string;
    readonly exitCode: number | null;
  }>((resolve, reject) => {
    let settled = false;
    const settleReject = (cause: unknown) => {
      if (settled) return;
      settled = true;
      reject(cause);
    };
    const settleResolve = (value: {
      readonly stdout: string;
      readonly stderr: string;
      readonly exitCode: number | null;
    }) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (outputOverflow) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > NATIVE_UI_OUTPUT_BUDGET_BYTES) {
        outputOverflow = true;
        void child.cleanup();
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_WORKER_STDERR_BYTES) return;
      const keep = chunk.subarray(0, MAX_WORKER_STDERR_BYTES - stderrBytes);
      stderrBytes += keep.length;
      stderrChunks.push(keep);
    });
    child.once("error", (cause: unknown) => settleReject(cause));
    child.once("close", (exitCode: number | null) => {
      if (outputOverflow) {
        settleResolve({
          stdout: JSON.stringify({
            ok: false,
            code: "output-budget-exceeded",
            message:
              "Windows native UI worker output exceeded the fixed 64 MiB output budget",
          }),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          exitCode: 0,
        });
        return;
      }
      settleResolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode,
      });
    });
    if (child.stdin === null) {
      void child.cleanup();
      settleReject(
        new WindowsNativeUiWorkerError(
          "Windows native UI worker did not open protocol stdin",
        ),
      );
      return;
    }
    child.stdin.on("error", (cause: unknown) => {
      void child.cleanup();
      settleReject(cause);
    });
    const encoded = Buffer.from(JSON.stringify(payload), "utf8");
    child.stdin.end(encoded);
  });

  return {
    resourceId: `windows-native-ui-worker:${String(child.pid)}`,
    result,
    cleanup: () => child.cleanup(),
  };
};

/**
 * Execute each Windows native UI capture inside a Job-Object-owned worker
 * process so hung PrintWindow or UI Automation calls can be terminated cleanly
 * on cancellation or deadline expiry without abandoning host resources.
 */
export const createWindowsNativeUiHelperRuntime = (
  operation: NativeUiToolName,
  environment: Readonly<NodeJS.ProcessEnv> = {},
  deadlineMs = DEFAULT_NATIVE_UI_DEADLINE_MS,
  getAuthority?: () => WindowsNativeAuthority,
  launchWorker: WindowsUiWorkerLauncher = launchOwnedWindowsUiWorker,
): NativeUiHelperRuntime => {
  const selectedEnvironment = snapshotEnvironment(environment, "win32");
  const deadline = Deadline.after(deadlineMs);
  const deadlineSignal = AbortSignal.timeout(deadlineMs);
  const operations = new ArtifactResourceScope();
  const ownedWorkers = new Set<OwnedWindowsUiWorker>();
  let authority: WindowsNativeAuthority | undefined;

  const cleanupWorker = async (
    worker: OwnedWindowsUiWorker,
  ): Promise<string | undefined> => {
    const cleaned = await worker.cleanup();
    if (cleaned.cleaned) {
      ownedWorkers.delete(worker);
      return undefined;
    }
    return cleaned.reason;
  };

  const cleanupLease = new AnalysisCleanupLease(async () => {
    for (const worker of ownedWorkers) void worker.cleanup();
    await operations.close();
    const reasons: string[] = [];
    for (const worker of [...ownedWorkers]) {
      const reason = await cleanupWorker(worker);
      if (reason !== undefined) reasons.push(`${worker.resourceId}: ${reason}`);
    }
    if (reasons.length > 0)
      throw new WindowsNativeUiWorkerError(
        `Windows native UI worker cleanup incomplete: ${reasons.join("; ")}`,
      );
  });

  const invoke: NativeUiHelper = (parameters, callerSignal) =>
    operations.run(async () => {
      const signal =
        callerSignal === undefined
          ? deadlineSignal
          : AbortSignal.any([callerSignal, deadlineSignal]);
      if (signal.aborted) throw new ExecFileOutputCancelledError(signal.reason);
      authority ??= resolveAuthority(operation, getAuthority);
      const remainingMs = Math.max(
        1,
        Math.min(MAX_NATIVE_UI_TRANSACTION_MS, deadline.remainingMs()),
      );
      const worker = launchWorker(
        {
          addonPath: PACKAGED_ADDON_PATH,
          request: { ...parameters, timeout_ms: remainingMs },
        },
        authority,
        selectedEnvironment,
      );
      ownedWorkers.add(worker);
      let abortCleanup: Promise<string | undefined> | undefined;
      let resolveAbort: (() => void) | undefined;
      const aborted = new Promise<void>((resolve) => {
        resolveAbort = resolve;
      });
      const onAbort = () => {
        abortCleanup ??= cleanupWorker(worker);
        resolveAbort?.();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const raced = await Promise.race([
          worker.result.then((outcome) => ({
            kind: "completed" as const,
            outcome,
          })),
          aborted.then(async () => {
            const reason = await (abortCleanup ?? cleanupWorker(worker));
            return { kind: "aborted" as const, reason };
          }),
        ]);
        if (raced.kind === "aborted") {
          void worker.result.catch(() => undefined);
          if (raced.reason !== undefined)
            throw new WindowsNativeUiWorkerError(
              `Windows native UI worker cleanup incomplete: ${raced.reason}`,
            );
          throw new ExecFileOutputCancelledError(signal.reason);
        }
        const outcome = raced.outcome;
        const cleanupReason = await (abortCleanup ?? cleanupWorker(worker));
        if (cleanupReason !== undefined)
          throw new WindowsNativeUiWorkerError(
            `Windows native UI worker cleanup incomplete: ${cleanupReason}`,
          );
        if (outcome.exitCode !== 0) {
          if (signal.aborted)
            throw new ExecFileOutputCancelledError(signal.reason);
          throw new WindowsNativeUiWorkerError(
            `Windows native UI worker exited with code ${String(outcome.exitCode)}: ${outcome.stderr.trim() || "no stderr"}`,
          );
        }
        const parsed = safeParseJson(outcome.stdout);
        if (!parsed.ok) {
          if (signal.aborted)
            throw new ExecFileOutputCancelledError(signal.reason);
          throw malformedInput(
            "native-ui-helper-output",
            `Windows native UI worker returned invalid JSON: ${parsed.error}`,
            { cause: parsed.cause },
          );
        }
        // Return completed JSON even if signal aborted at the completion edge
        // so finishNativeUiObservation can retain the completed observation.
        return parsed.value;
      } catch (cause: unknown) {
        await (abortCleanup ?? cleanupWorker(worker)).catch(() => undefined);
        if (signal.aborted && !(cause instanceof ExecFileOutputCancelledError))
          throw new ExecFileOutputCancelledError(signal.reason);
        if (cause instanceof Error) throw cause;
        throw new WindowsNativeUiWorkerError(errorMessage(cause), { cause });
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
    resources: () => [...ownedWorkers].map((worker) => worker.resourceId),
  };
};
