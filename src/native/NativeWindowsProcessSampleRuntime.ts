import { fileURLToPath } from "node:url";

import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import {
  WINDOWS_PROCESS_SAMPLE_OUTPUT_BUDGET_BYTES,
  type WindowsProcessSamplingResult,
} from "../domain/native/windowsProcessSampling.js";
import { malformedInput } from "../domain/parseFailure.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { safeParseJson } from "../domain/safeJson.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { ExecFileOutputCancelledError } from "../process/ExecFileOutput.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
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
import { NATIVE_WINDOWS_PROVIDER_IDENTITY } from "./NativeWindowsProviderIdentity.js";

const OPERATION = "sample_windows_process";
const MAX_WORKER_STDERR_BYTES = 64 * 1024;
const MAX_SINGLE_LINE_BYTES = WINDOWS_PROCESS_SAMPLE_OUTPUT_BUDGET_BYTES;
const WORKER_SCRIPT = fileURLToPath(
  new URL("../../scripts/windows-process-sample-worker.mjs", import.meta.url),
);
const PACKAGED_ADDON_PATH = fileURLToPath(
  new URL("../../native/windows/build/rea-windows-x64.node", import.meta.url),
);

class WindowsProcessSampleWorkerError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WindowsProcessSampleWorkerError";
  }
}

/** Narrow Job-Object-owned worker seam so blocked native reads stop immediately on abort. */
export interface OwnedWindowsProcessSampleWorker {
  readonly resourceId: string;
  request(
    payload: Readonly<{
      addonPath: string;
      request: Readonly<Record<string, unknown>>;
    }>,
  ): Promise<string>;
  cleanup(): Promise<WindowsJobCleanupResult>;
}

export type WindowsProcessSampleWorkerLauncher = (
  authority: WindowsNativeAuthority,
  environment: Readonly<NodeJS.ProcessEnv>,
) => OwnedWindowsProcessSampleWorker;

export interface WindowsProcessSampleRuntime {
  readonly probe: (
    request: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly cleanupLease: AnalysisCleanupLease;
  close(): Promise<void>;
  resources(): readonly string[];
}

const resolveAuthority = (
  getAuthority?: () => WindowsNativeAuthority,
): WindowsNativeAuthority => {
  let authority: WindowsNativeAuthority;
  try {
    authority = (getAuthority ?? requireWindowsNativeAuthority)();
  } catch (cause: unknown) {
    if (cause instanceof WindowsNativeAuthorityUnavailableError)
      throw new AnalysisCapabilityUnavailableError(
        NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
        OPERATION,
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
  if (authority.inspection.processSample !== true)
    throw new AnalysisCapabilityUnavailableError(
      NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
      OPERATION,
      "The loaded Windows native addon does not support read-only process sampling (processSample unavailable or older addon).",
      {
        userMessage:
          "Windows read-only process sampling is unavailable in the loaded Windows native controls.",
        remediationAction:
          "Install or build the matching current Windows x64 REA native controls with processSample support.",
      },
    );
  if (authority.inspection.protocolStdin !== true)
    throw new AnalysisCapabilityUnavailableError(
      NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
      OPERATION,
      "The loaded Windows native addon does not support protocolStdin required for stoppable process sampling.",
      {
        userMessage:
          "Windows read-only process sampling requires protocolStdin support in the bundled Windows native controls.",
        remediationAction:
          "Install or build the matching current Windows x64 REA native controls.",
      },
    );
  return authority;
};

const launchOwnedWindowsProcessSampleWorker: WindowsProcessSampleWorkerLauncher =
  (authority, environment) => {
    const workerEnvironment: NodeJS.ProcessEnv = { ...environment };
    delete workerEnvironment.NODE_OPTIONS;
    const child = new WindowsOwnedProcess(
      process.execPath,
      [WORKER_SCRIPT],
      undefined,
      workerEnvironment,
      false,
      { protocolStdin: true, authority },
    );
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let pending:
      | {
          readonly resolve: (line: string) => void;
          readonly reject: (cause: unknown) => void;
        }
      | undefined;
    let buffered = Buffer.alloc(0);
    let closedError: Error | undefined;

    const failPending = (cause: Error) => {
      closedError ??= cause;
      const active = pending;
      pending = undefined;
      active?.reject(cause);
    };

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_WORKER_STDERR_BYTES) return;
      const keep = chunk.subarray(0, MAX_WORKER_STDERR_BYTES - stderrBytes);
      stderrBytes += keep.length;
      stderrChunks.push(keep);
    });

    child.stdout.on("data", (chunk: Buffer) => {
      if (closedError !== undefined) return;
      if (buffered.length + chunk.length > MAX_SINGLE_LINE_BYTES) {
        void child.cleanup();
        failPending(
          new WindowsProcessSampleWorkerError(
            "Windows process sampling worker output exceeded the fixed 64 MiB output budget",
          ),
        );
        return;
      }
      buffered = Buffer.concat([buffered, chunk]);
      while (true) {
        const newlineIndex = buffered.indexOf(0x0a);
        if (newlineIndex === -1) break;
        const line = buffered.subarray(0, newlineIndex).toString("utf8").trim();
        buffered = buffered.subarray(newlineIndex + 1);
        if (line.length === 0) continue;
        if (pending === undefined) {
          void child.cleanup();
          failPending(
            new WindowsProcessSampleWorkerError(
              "Windows process sampling worker emitted unsolicited output",
            ),
          );
          return;
        }
        const active = pending;
        pending = undefined;
        active.resolve(line);
      }
    });

    child.once("error", (cause: unknown) => {
      failPending(
        cause instanceof Error
          ? cause
          : new WindowsProcessSampleWorkerError(errorMessage(cause), { cause }),
      );
    });
    child.once("close", (exitCode: number | null) => {
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      failPending(
        new WindowsProcessSampleWorkerError(
          `Windows process sampling worker exited with code ${String(exitCode)}: ${stderr || "no stderr"}`,
        ),
      );
    });

    if (child.stdin !== null) {
      child.stdin.on("error", (cause: unknown) => {
        void child.cleanup();
        failPending(
          cause instanceof Error
            ? cause
            : new WindowsProcessSampleWorkerError(errorMessage(cause), {
                cause,
              }),
        );
      });
    }

    const request = (
      payload: Readonly<{
        addonPath: string;
        request: Readonly<Record<string, unknown>>;
      }>,
    ): Promise<string> => {
      if (closedError !== undefined) return Promise.reject(closedError);
      if (
        child.stdin === null ||
        child.stdin.destroyed ||
        child.stdin.writableEnded
      ) {
        void child.cleanup();
        return Promise.reject(
          new WindowsProcessSampleWorkerError(
            "Windows process sampling worker stdin is unavailable",
          ),
        );
      }
      if (pending !== undefined)
        return Promise.reject(
          new WindowsProcessSampleWorkerError(
            "Windows process sampling worker already has an in-flight probe",
          ),
        );
      const encoded = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
      return new Promise<string>((resolve, reject) => {
        pending = { resolve, reject };
        child.stdin?.write(encoded);
      });
    };

    return {
      resourceId: `windows-process-sample-worker:${String(child.pid)}`,
      request,
      cleanup: () => child.cleanup(),
    };
  };

/**
 * Own one reusable Job-Object worker process per sampling call so rapid 50 ms
 * probes incur zero per-sample spawn overhead while cancellation terminates
 * even a stalled file read via TerminateJobObject.
 */
export const createWindowsProcessSampleRuntime = (
  environment: Readonly<NodeJS.ProcessEnv> = {},
  getAuthority?: () => WindowsNativeAuthority,
  launchWorker: WindowsProcessSampleWorkerLauncher = launchOwnedWindowsProcessSampleWorker,
): WindowsProcessSampleRuntime => {
  const selectedEnvironment = snapshotEnvironment(environment, "win32");
  const operations = new ArtifactResourceScope();
  const ownedWorkers = new Set<OwnedWindowsProcessSampleWorker>();
  let authority: WindowsNativeAuthority | undefined;
  let activeWorker: OwnedWindowsProcessSampleWorker | undefined;

  const pendingCleanups = new Map<
    OwnedWindowsProcessSampleWorker,
    Promise<string | undefined>
  >();

  const cleanupWorker = (
    worker: OwnedWindowsProcessSampleWorker,
  ): Promise<string | undefined> => {
    const inFlight = pendingCleanups.get(worker);
    if (inFlight !== undefined) return inFlight;
    if (activeWorker === worker) activeWorker = undefined;
    const promise = worker
      .cleanup()
      .then((cleaned) => {
        if (cleaned.cleaned) {
          ownedWorkers.delete(worker);
          return undefined;
        }
        return cleaned.reason;
      })
      .finally(() => {
        pendingCleanups.delete(worker);
      });
    pendingCleanups.set(worker, promise);
    return promise;
  };

  const cleanupLease = new AnalysisCleanupLease(async () => {
    const initialCleanups = new Map<
      OwnedWindowsProcessSampleWorker,
      Promise<string | undefined>
    >();
    for (const worker of [...ownedWorkers]) {
      initialCleanups.set(worker, cleanupWorker(worker));
    }
    await operations.close();
    const reasons: string[] = [];
    for (const [worker, promise] of initialCleanups) {
      const reason = await promise;
      if (reason !== undefined) reasons.push(`${worker.resourceId}: ${reason}`);
    }
    for (const worker of [...ownedWorkers]) {
      if (initialCleanups.has(worker)) continue;
      const reason = await cleanupWorker(worker);
      if (reason !== undefined) reasons.push(`${worker.resourceId}: ${reason}`);
    }
    if (reasons.length > 0)
      throw new WindowsProcessSampleWorkerError(
        `Windows process sampling worker cleanup incomplete: ${reasons.join("; ")}`,
      );
  });

  const probe = (
    request: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<unknown> =>
    operations.run(async () => {
      const isAborted = (): boolean => signal?.aborted === true;
      if (isAborted()) throw new ExecFileOutputCancelledError(signal?.reason);
      authority ??= resolveAuthority(getAuthority);
      let worker = activeWorker;
      if (worker === undefined) {
        worker = launchWorker(authority, selectedEnvironment);
        ownedWorkers.add(worker);
        activeWorker = worker;
      }
      let abortCleanup: Promise<string | undefined> | undefined;
      let resolveAbort: (() => void) | undefined;
      const aborted = new Promise<void>((resolve) => {
        resolveAbort = resolve;
      });
      const onAbort = () => {
        abortCleanup ??= cleanupWorker(worker);
        resolveAbort?.();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const replyPromise = worker.request({
          addonPath: PACKAGED_ADDON_PATH,
          request,
        });
        const raced =
          signal === undefined
            ? { kind: "completed" as const, line: await replyPromise }
            : await Promise.race([
                replyPromise.then((line) => ({
                  kind: "completed" as const,
                  line,
                })),
                aborted.then(async () => {
                  const reason = await (abortCleanup ?? cleanupWorker(worker));
                  return { kind: "aborted" as const, reason };
                }),
              ]);
        if (raced.kind === "aborted") {
          void replyPromise.catch(() => undefined);
          throw new ExecFileOutputCancelledError(signal?.reason);
        }
        const parsed = safeParseJson(raced.line);
        if (!parsed.ok) {
          if (isAborted())
            throw new ExecFileOutputCancelledError(signal?.reason);
          throw malformedInput(
            "windows-process-sample-worker-output",
            `Windows process sampling worker returned invalid JSON: ${parsed.error}`,
            { cause: parsed.cause },
          );
        }
        return parsed.value;
      } catch (cause: unknown) {
        await (abortCleanup ?? cleanupWorker(worker)).catch(() => undefined);
        if (isAborted() && !(cause instanceof ExecFileOutputCancelledError))
          throw new ExecFileOutputCancelledError(signal?.reason);
        if (cause instanceof Error) throw cause;
        throw new WindowsProcessSampleWorkerError(errorMessage(cause), {
          cause,
        });
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    });

  return {
    probe,
    cleanupLease,
    close: () => cleanupLease.release(),
    resources: () => [...ownedWorkers].map((worker) => worker.resourceId),
  };
};

/** Live cleanup error retaining uncleaned Windows process-sampling runtimes for retry. */
export class NativeWindowsCleanupError extends ProviderCleanupError {
  readonly runtimes: readonly WindowsProcessSampleRuntime[];

  constructor(
    failures: readonly {
      readonly runtime: WindowsProcessSampleRuntime;
      readonly cause: unknown;
    }[],
    operation: string,
    partialObservation?: WindowsProcessSamplingResult,
  ) {
    const runtimes = failures.map(({ runtime }) => runtime);
    const resources = () =>
      runtimes
        .filter((runtime) => !runtime.cleanupLease.released)
        .flatMap((runtime) => runtime.resources());
    super(
      NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
      resources(),
      {
        reason: "Windows process sampling runtime cleanup remains incomplete",
        failures: failures.map(({ runtime, cause }) => ({
          resources: [...runtime.resources()],
          reason: errorMessage(cause),
        })),
      },
      {
        operation,
        cause: new AggregateError(
          failures.map(({ cause }) => cause),
          "Windows process sampling runtime cleanup failed",
        ),
        partialObservation,
        ...(partialObservation === undefined
          ? {}
          : { completedObservation: partialObservation }),
      },
    );
    this.runtimes = runtimes;
    new AnalysisCleanupLeaseGroup(
      this,
      runtimes.map((runtime) => runtime.cleanupLease),
    );
    this.bindCleanupResourceOwner({
      get cleanupResources() {
        return resources();
      },
    });
  }
}
