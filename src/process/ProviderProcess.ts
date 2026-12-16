import { ProcessEventWaiters } from "./ProcessEventWaiters.js";
import { err, ok, type Result } from "../domain/result.js";
import { AnalysisCleanupRelease } from "../domain/analysisCleanupRelease.js";
import type { AnalysisCleanupReleaseClaim } from "../domain/analysisErrorBase.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { DarwinProcessOwnershipInspectionError } from "./DarwinProcessRunTokenReader.js";
import {
  processInspectionCleanupFailures,
  type ProcessInspectionCleanupFailure,
} from "./ProcessInspectionCleanup.js";
import { assertProcessOwnershipInspectionActive } from "./ProcessInspectionCancellation.js";
import { ProcessAdmissionError } from "./ProcessAdmissionError.js";
import { nameSpawnedExecutable } from "./launchFailure.js";
import { spawn, type ChildProcess } from "node:child_process";
import type { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";

import {
  WindowsOwnedProcess,
  isWindowsExecutableLaunchFailure,
} from "../windows/WindowsOwnedProcess.js";

import {
  materializeProcessOutputToken,
  ProcessOutputTokenScanner,
  type ProviderProcessOutputToken,
  type RawProcessOutputToken,
} from "./ProcessOutputTokenScanner.js";

import type {
  OwnedProcessGroup,
  ProcessOwnershipBaseline,
  ProcessCleanupFailure,
  ProcessCleanupResult,
} from "./ProcessOwnership.js";
import {
  prepareProcessOwnershipInspection,
  systemProcessOwnershipHost,
} from "./ProcessOwnershipObservation.js";
import { ProcessOwnershipEvidenceOwner } from "./ProcessOwnershipEvidence.js";
import { mergeEnvironmentOverrides } from "./snapshotEnvironment.js";
import {
  RUNTIME_EXHAUSTION_TOKENS,
  runtimeExhaustion,
  type ManagedRuntime,
  type RuntimeExhaustion,
} from "./RuntimeExhaustion.js";
import { isStrictUtf8 } from "../domain/strictUtf8.js";
import { errorMessage } from "../kernel/errorMessage.js";

const DEFAULT_TERMINATION_GRACE_MS = 250;
const DEFAULT_KILL_GRACE_MS = 1_000;
const OUTPUT_CLOSE_GRACE_MS = 1_000;
const MAX_LATE_OUTPUT_BYTES = 64 * 1024;

export interface OwnedProviderProcessSpawnOptions {
  readonly command: string;
  readonly arguments: readonly string[];
  readonly runId: string;
  readonly expectedCommand?: string | null;
  readonly windowsVerbatimArguments?: boolean;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly hostEnvironment?: NodeJS.ProcessEnv;
  readonly stdin?: "pipe";
  readonly memoryLimitBytes?: number;
  readonly sweepTokenOwnedProcesses?: boolean;
  readonly signal?: AbortSignal;
  /**
   * Synchronous launch-boundary observation; must not throw. Preparation does
   * not emit an event. `attempting` means execution may begin; `not_started`
   * follows only when the launcher proves that process creation failed.
   */
  readonly onLaunchState?: (state: "attempting" | "not_started") => void;
}

export interface SpawnedOwnedProviderProcess {
  readonly process: ProviderProcessHandle;
  readonly ownership: OwnedProcessGroup;
  readonly cleanup?: () => Promise<ProcessCleanupResult>;
  readonly requestStop?: (signal: NodeJS.Signals) => boolean;
}

export interface ProcessTerminationPolicy {
  readonly signal: NodeJS.Signals;
  readonly graceMs: number;
}

export interface ProviderProcessHandle extends Pick<
  EventEmitter,
  "on" | "once" | "off"
> {
  readonly pid?: number | undefined;
  readonly stdout: Readable | null;
  readonly stdin?: Writable | null;
  readonly stderr: Readable | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly memoryLimitReached?: boolean;
  readonly outputIncomplete?: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  unref?(): void;
  ref?(): void;
}

export type ProviderProcessLaunch =
  | {
      readonly process: ProviderProcessHandle;
      readonly ownsProcessLifetime: false;
      readonly ownership?: never;
      readonly cleanup?: never;
    }
  | {
      readonly process: ProviderProcessHandle;
      readonly ownsProcessLifetime: true;
      readonly ownership?: OwnedProcessGroup;
      readonly cleanup?: () => Promise<ProcessCleanupResult>;
      readonly requestStop?: (signal: NodeJS.Signals) => boolean;
    };

export interface ProviderProcessExitObservation {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface ProviderProcessSnapshot {
  readonly diagnosticTruncated?: boolean;
  readonly stdout: {
    readonly text: string;
    readonly invalidUtf8?: true;
    readonly bytes: number;
    readonly observedBytes: number;
  };
  readonly stderr: {
    readonly text: string;
    readonly invalidUtf8?: true;
    readonly bytes: number;
    readonly observedBytes: number;
  };
  readonly exitCode: number | null | undefined;
  readonly signal: NodeJS.Signals | null | undefined;
  readonly memoryLimitReached?: true;
  readonly stopRequested?: true;
  readonly outputIncomplete?: true;
  readonly runtimeExhaustion?: RuntimeExhaustion;
}

declare const processOutputCheckpointBrand: unique symbol;
export interface ProviderProcessOutputCheckpoint {
  readonly [processOutputCheckpointBrand]: true;
}

export interface ProviderProcessOutputSince {
  readonly snapshot: ProviderProcessSnapshot;
  readonly complete: boolean;
  readonly markers?: readonly (ProviderProcessOutputToken & {
    readonly stream: "stdout" | "stderr";
  })[];
}

const outputCheckpoints = new WeakMap<
  ProviderProcessOutputCheckpoint,
  {
    readonly owner: ProviderProcessSupervisor;
    readonly epoch: number;
    readonly stdout: number;
    readonly stderr: number;
  }
>();

export type ProviderProcessDiagnostic =
  | {
      readonly type: "output";
      readonly stream: "stdout" | "stderr";
      readonly bytes: number;
      readonly totalBytes: number;
      readonly truncated?: boolean;
    }
  | {
      readonly type: "exit";
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly snapshot: ProviderProcessSnapshot;
    }
  | {
      readonly type: "output-close";
      readonly snapshot: ProviderProcessSnapshot;
    }
  | {
      readonly type: "error";
      readonly message: string;
      readonly cause?: Error;
    };

export type ProcessDiagnosticBudget =
  | number
  | { readonly stdout: number; readonly stderr: number };

export interface ProviderProcessSupervisorOptions {
  readonly captureStdout?: boolean;
  readonly maxDiagnosticBytes?: ProcessDiagnosticBudget;
  readonly diagnosticRetention?: "head" | "tail";
  readonly onDiagnostic?: (event: ProviderProcessDiagnostic) => void;
  readonly onMemoryLimit?: () => void;
}

export type ProviderProcessOutputTokenOptions =
  | {
      readonly outputToken?: string;
      readonly runtime?: never;
    }
  | {
      readonly runtime: ManagedRuntime;
      readonly outputToken?: never;
    };

export interface ProviderProcessStopOptions {
  readonly cleanupResult?: ProcessCleanupResult;
  readonly terminationGraceMs?: number;
  readonly killGraceMs?: number;
  readonly termination?: ProcessTerminationPolicy;
}

export interface ProviderProcessInspectionCleanup {
  readonly causes: readonly unknown[];
  readonly failures: readonly {
    readonly failure: ProcessInspectionCleanupFailure;
    readonly cause: unknown;
  }[];
}

export type ProviderProcessStopResult =
  | {
      readonly status:
        | "not-owned"
        | "already-exited"
        | "verified-cleanup"
        | "terminated"
        | "killed";
    }
  | {
      readonly status: "incomplete";
      readonly reason: string;
      readonly cleanupResult?: ProcessCleanupFailure;
      readonly inspectionCleanup?: ProviderProcessInspectionCleanup;
    };

const incompleteCleanup = (
  failure: ProcessCleanupFailure,
): ProviderProcessStopResult => ({
  status: "incomplete",
  reason: failure.reason,
  cleanupResult: failure,
});

export const spawnOwnedProviderProcess = async (
  options: OwnedProviderProcessSpawnOptions,
): Promise<SpawnedOwnedProviderProcess> => {
  assertProcessOwnershipInspectionActive(options.signal);
  await prepareProcessOwnershipInspection(options.signal);
  assertProcessOwnershipInspectionActive(options.signal);
  const platform = options.platform ?? HOST_PLATFORM.platform;
  const sweepTokenOwnedProcesses =
    options.sweepTokenOwnedProcesses === true && platform !== "win32";
  let captureBaseline: ProcessOwnershipBaseline | undefined;
  if (sweepTokenOwnedProcesses) {
    const capture = systemProcessOwnershipHost.captureBaseline;
    if (capture === undefined)
      throw new ProcessAdmissionError("baseline_unavailable");
    captureBaseline = await capture(options.signal);
    assertProcessOwnershipInspectionActive(options.signal);
  }
  const hostEnvironment = options.hostEnvironment ?? process.env;
  const selectedEnvironment = mergeEnvironmentOverrides(
    hostEnvironment,
    options.env ?? {},
    platform,
  );
  const environment = mergeEnvironmentOverrides(
    selectedEnvironment,
    { REA_PROCESS_RUN_ID: options.runId },
    platform,
  );
  if (platform === "win32" && HOST_PLATFORM.platform === "win32") {
    // A native constructor failure can occur after execution begins. Retain
    // the attempted state unless the native boundary supplies no-start proof.
    options.onLaunchState?.("attempting");
    let child: WindowsOwnedProcess;
    try {
      child = new WindowsOwnedProcess(
        options.command,
        options.arguments,
        options.cwd,
        environment,
        options.windowsVerbatimArguments ?? false,
        {
          protocolStdin: options.stdin === "pipe",
          ...(options.memoryLimitBytes === undefined
            ? {}
            : { memoryLimitBytes: options.memoryLimitBytes }),
        },
      );
    } catch (cause) {
      if (isWindowsExecutableLaunchFailure(cause))
        options.onLaunchState?.("not_started");
      throw cause;
    }
    return {
      process: child,
      ownership: {
        runId: options.runId,
        leaderPid: child.pid,
        processGroupId: child.pid,
        expectedParentPid: process.pid,
      },
      cleanup: () => child.cleanup(),
    };
  }
  if (options.memoryLimitBytes !== undefined)
    throw new ProcessAdmissionError("memory_limit_unsupported");
  let child: ChildProcess;
  options.onLaunchState?.("attempting");
  try {
    child = spawn(options.command, [...options.arguments], {
      shell: false,
      windowsHide: true,
      stdio: [options.stdin ?? "ignore", "pipe", "pipe"],
      detached: platform !== "win32",
      windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,
      env: environment,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    await waitForSpawn(child);
  } catch (cause: unknown) {
    // A pre-spawn error proves no execution; later failures belong to the
    // supervisor. Preserve that fact alongside the exact executable diagnostic.
    options.onLaunchState?.("not_started");
    throw nameSpawnedExecutable(cause, options.command);
  }
  const pid = child.pid;
  if (pid === undefined)
    throw new ProcessAdmissionError("launcher_pid_missing");
  const ownership: OwnedProcessGroup = {
    runId: options.runId,
    leaderPid: pid,
    processGroupId: pid,
    expectedParentPid: process.pid,
    evidenceOwner: new ProcessOwnershipEvidenceOwner(),
    ...(sweepTokenOwnedProcesses
      ? {
          sweepTokenOwnedProcesses: true,
          captureBaseline: captureBaseline!,
        }
      : {}),
    ...(options.expectedCommand === null
      ? {}
      : { expectedCommand: options.expectedCommand ?? options.command }),
  };
  return {
    process: child,
    ownership,
    requestStop: (signal) => signalUnreapedGroup(child, pid, signal),
  };
};

const signalUnreapedGroup = (
  child: ChildProcess,
  processGroupId: number,
  signal: NodeJS.Signals,
): boolean => {
  if (child.exitCode !== null || child.signalCode !== null) return false;
  try {
    process.kill(-processGroupId, signal);
    return true;
  } catch {
    return false;
  }
};

export class ProviderProcessSupervisor {
  readonly #options: ProviderProcessSupervisorOptions &
    ProviderProcessOutputTokenOptions;
  readonly #stdout = new ProcessOutputCapture();
  readonly #stderr = new ProcessOutputCapture();
  readonly #exit = new ProcessEventWaiters();
  readonly #outputClose = new ProcessEventWaiters();
  #outputClosed = false;
  #outputIncomplete = false;
  #stdoutObservedBytes = 0;
  #stderrObservedBytes = 0;
  #diagnosticTruncated = false;
  #stdoutMarker: ProcessOutputTokenScanner | undefined;
  #stderrMarker: ProcessOutputTokenScanner | undefined;
  readonly #onStdout = (chunk: Buffer | string): void => {
    this.#capture("stdout", this.#stdout, chunk);
  };
  readonly #onStderr = (chunk: Buffer | string): void => {
    this.#capture("stderr", this.#stderr, chunk);
  };
  readonly #onStdoutEnd = (): void => {
    this.#stdoutMarker?.finish();
  };
  readonly #onStderrEnd = (): void => {
    this.#stderrMarker?.finish();
  };
  readonly #onStdoutError = (cause: Error): void => {
    this.#recordStreamError("stdout", cause);
  };
  readonly #onStderrError = (cause: Error): void => {
    this.#recordStreamError("stderr", cause);
  };
  readonly #onExit = (
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void => {
    this.#recordExit(code, signal);
  };
  readonly #onClose = (
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void => {
    this.#recordExit(code, signal);
    this.#outputClosed = true;
    const onDiagnostic = this.#options.onDiagnostic;
    if (!this.#disposed && onDiagnostic !== undefined) {
      const raw = this.#captureSnapshotRaw();
      onDiagnostic(
        diagnosticEventWithLazySnapshot({ type: "output-close" }, raw),
      );
    }
    this.#outputClose.notify();
  };
  readonly #onMemoryLimit = (): void => {
    this.#options.onMemoryLimit?.();
  };
  readonly #onError = (cause: Error): void => {
    this.#options.onDiagnostic?.({
      type: "error",
      message: cause.message,
      cause,
    });
  };
  #exitObservation: ProviderProcessExitObservation | undefined;
  #stopPromise: Promise<ProviderProcessStopResult> | undefined;
  #stopRequested = false;
  readonly #release = new AnalysisCleanupRelease();
  #disposed = false;
  #maxAggregateDiagnosticBytes: number | undefined;
  readonly #maxStreamDiagnosticBytes:
    | Exclude<ProcessDiagnosticBudget, number>
    | undefined;
  #outputEpoch = 0;
  readonly #inspectionCleanup = new Map<
    object,
    {
      readonly failure: ProcessInspectionCleanupFailure;
      readonly origin: unknown;
      cause: unknown;
    }
  >();

  constructor(
    readonly launch: ProviderProcessLaunch,
    options: ProviderProcessSupervisorOptions &
      ProviderProcessOutputTokenOptions = {},
  ) {
    this.#options = options;
    const budget = options.maxDiagnosticBytes;
    if (typeof budget === "number") this.#maxAggregateDiagnosticBytes = budget;
    else if (budget !== undefined)
      this.#maxStreamDiagnosticBytes = {
        stdout: budget.stdout,
        stderr: budget.stderr,
      };
    this.#resetMarkers();
    if (options.captureStdout !== false)
      this.#attach(launch.process.stdout, "stdout");
    this.#attach(launch.process.stderr, "stderr");
    launch.process.once("exit", this.#onExit);
    launch.process.once("close", this.#onClose);
    launch.process.on("error", this.#onError);
    if (this.#options.onMemoryLimit !== undefined)
      launch.process.once("memory-limit", this.#onMemoryLimit);
    if (launch.process.exitCode !== null || launch.process.signalCode !== null)
      this.#recordExit(launch.process.exitCode, launch.process.signalCode);
  }

  observedExit(): ProviderProcessExitObservation | undefined {
    const exit = this.#exitObservation;
    if (exit === undefined) return undefined;
    return { code: exit.code, signal: exit.signal };
  }

  observedOutputClose(): boolean {
    return this.#outputClosed;
  }

  snapshot(): ProviderProcessSnapshot {
    const outputIncomplete =
      this.#outputIncomplete || this.launch.process.outputIncomplete === true;
    return {
      ...(this.#diagnosticTruncated || outputIncomplete
        ? { diagnosticTruncated: true }
        : {}),
      stdout: this.#stdout.snapshot(this.#stdoutObservedBytes),
      stderr: this.#stderr.snapshot(this.#stderrObservedBytes),
      exitCode: this.#exitObservation?.code,
      signal: this.#exitObservation?.signal,
      ...(this.launch.process.memoryLimitReached === true
        ? { memoryLimitReached: true }
        : {}),
      ...(this.#stopRequested ? { stopRequested: true } : {}),
      ...(outputIncomplete ? { outputIncomplete: true } : {}),
      ...this.#runtimeExhaustionWithin({ stdout: 0, stderr: 0 }),
    };
  }

  #captureSnapshotRaw(): RawProviderProcessSnapshot {
    const outputIncomplete =
      this.#outputIncomplete || this.launch.process.outputIncomplete === true;
    return {
      diagnosticTruncated: this.#diagnosticTruncated || outputIncomplete,
      stdout: this.#stdout.snapshotRaw(this.#stdoutObservedBytes),
      stderr: this.#stderr.snapshotRaw(this.#stderrObservedBytes),
      exitCode: this.#exitObservation?.code,
      signal: this.#exitObservation?.signal,
      memoryLimitReached: this.launch.process.memoryLimitReached === true,
      stopRequested: this.#stopRequested,
      outputIncomplete,
      runtimeExhaustion: this.#captureRuntimeExhaustionWithin({
        stdout: 0,
        stderr: 0,
      }),
    };
  }

  checkpointOutput(): ProviderProcessOutputCheckpoint {
    const checkpoint = Object.freeze({}) as ProviderProcessOutputCheckpoint;
    outputCheckpoints.set(checkpoint, {
      owner: this,
      epoch: this.#outputEpoch,
      stdout: this.#stdoutObservedBytes,
      stderr: this.#stderrObservedBytes,
    });
    return checkpoint;
  }

  snapshotOutputSince(
    checkpoint: ProviderProcessOutputCheckpoint,
  ): ProviderProcessOutputSince {
    const position =
      typeof checkpoint === "object" && checkpoint !== null
        ? outputCheckpoints.get(checkpoint)
        : undefined;
    if (
      position === undefined ||
      position.owner !== this ||
      position.epoch !== this.#outputEpoch
    )
      return {
        snapshot: {
          stdout: { text: "", bytes: 0, observedBytes: 0 },
          stderr: { text: "", bytes: 0, observedBytes: 0 },
          exitCode: this.#exitObservation?.code,
          signal: this.#exitObservation?.signal,
          outputIncomplete: true,
          diagnosticTruncated: true,
        },
        complete: false,
      };
    const stdout = this.#stdout.snapshotRange(
      position.stdout,
      this.#stdoutObservedBytes,
    );
    const stderr = this.#stderr.snapshotRange(
      position.stderr,
      this.#stderrObservedBytes,
    );
    const incomplete =
      stdout.complete === false ||
      stderr.complete === false ||
      this.#outputIncomplete ||
      this.launch.process.outputIncomplete === true;
    return {
      snapshot: {
        ...(incomplete ? { diagnosticTruncated: true } : {}),
        stdout: stdout.stream,
        stderr: stderr.stream,
        exitCode: this.#exitObservation?.code,
        signal: this.#exitObservation?.signal,
        ...(this.launch.process.memoryLimitReached === true
          ? { memoryLimitReached: true }
          : {}),
        ...(incomplete ? { outputIncomplete: true } : {}),
        ...this.#runtimeExhaustionWithin(position),
      },
      complete: !incomplete,
      ...this.#markersWithin(position),
    };
  }

  #markersWithin(position: {
    readonly stdout: number;
    readonly stderr: number;
  }): Pick<ProviderProcessOutputSince, "markers"> {
    const stdout = this.#stdoutMarker?.latestWithin(
      position.stdout,
      this.#stdoutObservedBytes,
    );
    const stderr = this.#stderrMarker?.latestWithin(
      position.stderr,
      this.#stderrObservedBytes,
    );
    const markers = [
      ...(stdout === undefined
        ? []
        : [{ stream: "stdout" as const, ...stdout }]),
      ...(stderr === undefined
        ? []
        : [{ stream: "stderr" as const, ...stderr }]),
    ];
    return markers.length === 0 ? {} : { markers };
  }

  #captureRuntimeExhaustionWithin(position: {
    readonly stdout: number;
    readonly stderr: number;
  }): RawRuntimeExhaustion | undefined {
    const runtime = this.#options.runtime;
    if (runtime === undefined) return undefined;
    const stderr = this.#stderrMarker?.snapshotLatestWithin(
      position.stderr,
      this.#stderrObservedBytes,
    );
    if (stderr !== undefined)
      return { runtime, stream: "stderr", token: stderr };
    const stdout = this.#stdoutMarker?.snapshotLatestWithin(
      position.stdout,
      this.#stdoutObservedBytes,
    );
    return stdout === undefined
      ? undefined
      : { runtime, stream: "stdout", token: stdout };
  }

  #runtimeExhaustionWithin(position: {
    readonly stdout: number;
    readonly stderr: number;
  }): Pick<ProviderProcessSnapshot, "runtimeExhaustion"> {
    const raw = this.#captureRuntimeExhaustionWithin(position);
    return raw === undefined
      ? {}
      : { runtimeExhaustion: materializeRuntimeExhaustion(raw) };
  }

  #resetMarkers(): void {
    const runtime = this.#options.runtime;
    const marker =
      runtime === undefined
        ? this.#options.outputToken
        : RUNTIME_EXHAUSTION_TOKENS[runtime];
    this.#stdoutMarker =
      marker === undefined ? undefined : new ProcessOutputTokenScanner(marker);
    this.#stderrMarker =
      marker === undefined ? undefined : new ProcessOutputTokenScanner(marker);
  }

  resetOutput(): void {
    this.#outputEpoch += 1;
    this.#stdout.reset();
    this.#stderr.reset();
    this.#stdoutObservedBytes = 0;
    this.#stderrObservedBytes = 0;
    this.#diagnosticTruncated = false;
    this.#resetMarkers();
  }

  async waitForExit(timeoutMs: number): Promise<boolean> {
    return this.#exit.wait(this.#exitObservation !== undefined, timeoutMs);
  }

  async waitForOutputClose(
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.#outputClose.wait(this.#outputClosed, timeoutMs, signal);
  }

  limitAdditionalOutputBytes(maxBytes: number): void {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
      throw new RangeError(
        "Additional output limit must be a non-negative safe integer.",
      );
    const retained = this.#stdout.bytes + this.#stderr.bytes;
    const requestedLimit = Math.min(
      Number.MAX_SAFE_INTEGER,
      retained + maxBytes,
    );
    this.#maxAggregateDiagnosticBytes =
      this.#maxAggregateDiagnosticBytes === undefined
        ? requestedLimit
        : Math.min(this.#maxAggregateDiagnosticBytes, requestedLimit);
  }

  unrefOutputStreams(): void {
    for (const stream of [
      this.launch.process.stdout,
      this.launch.process.stderr,
    ]) {
      const unref = (stream as (Readable & { unref?: () => void }) | null)
        ?.unref;
      unref?.call(stream);
    }
  }

  retainInspectionFailure(cause: unknown): void {
    for (const failure of processInspectionCleanupFailures(cause)) {
      const owner =
        failure instanceof DarwinProcessOwnershipInspectionError
          ? failure.cleanupOwner
          : failure.owner;
      const key = owner ?? failure;
      if (this.#inspectionCleanup.has(key)) continue;
      this.#inspectionCleanup.set(key, {
        failure,
        origin: cause,
        cause:
          failure instanceof DarwinProcessOwnershipInspectionError
            ? (failure.cleanupFailure ?? failure)
            : failure.cleanupCause,
      });
    }
  }

  async #retryInspectionCleanup(): Promise<void> {
    for (const [key, retained] of this.#inspectionCleanup) {
      const owner =
        retained.failure instanceof DarwinProcessOwnershipInspectionError
          ? retained.failure.cleanupOwner
          : retained.failure.owner;
      if (owner === undefined) continue;
      try {
        await owner.close();
        this.#inspectionCleanup.delete(key);
      } catch (cause: unknown) {
        retained.cause = cause;
      }
    }
  }

  #inspectionCleanupSnapshot(): ProviderProcessInspectionCleanup {
    const retained = [...this.#inspectionCleanup.values()];
    return {
      causes: [...new Set(retained.map(({ origin }) => origin))],
      failures: retained.map(({ failure, cause }) => ({ failure, cause })),
    };
  }

  async retryInspectionCleanup(): Promise<
    Result<void, ProviderProcessInspectionCleanup>
  > {
    await this.#retryInspectionCleanup();
    return this.#inspectionCleanup.size === 0
      ? ok(undefined)
      : err(this.#inspectionCleanupSnapshot());
  }

  #inspectionStopFailure(reason: string): ProviderProcessStopResult {
    return {
      status: "incomplete",
      reason,
      ...(this.#inspectionCleanup.size === 0
        ? {}
        : { inspectionCleanup: this.#inspectionCleanupSnapshot() }),
    };
  }

  get cleanupRelease(): AnalysisCleanupReleaseClaim {
    return this.#release;
  }

  stop(
    options: ProviderProcessStopOptions = {},
  ): Promise<ProviderProcessStopResult> {
    if (this.launch.ownsProcessLifetime && this.#exitObservation === undefined)
      this.#stopRequested = true;
    this.#stopPromise ??= this.#stop(options)
      .then((result) => {
        if (result.status === "incomplete") this.#stopPromise = undefined;
        else if (result.status !== "not-owned") this.#release.confirm();
        return result;
      })
      .catch((cause: unknown) => {
        this.#stopPromise = undefined;
        throw cause;
      });
    return this.#stopPromise;
  }

  dispose(): void {
    if (this.#disposed) return;
    if (!this.#outputClosed) this.#outputIncomplete = true;
    this.#disposed = true;
    this.launch.process.stdout?.off("data", this.#onStdout);
    this.launch.process.stdout?.off("error", this.#onStdoutError);
    this.launch.process.stdout?.off("end", this.#onStdoutEnd);
    this.launch.process.stderr?.off("data", this.#onStderr);
    this.launch.process.stderr?.off("error", this.#onStderrError);
    this.launch.process.stderr?.off("end", this.#onStderrEnd);
    this.launch.process.off("exit", this.#onExit);
    this.launch.process.off("close", this.#onClose);
    this.launch.process.off("error", this.#onError);
    this.launch.process.off("memory-limit", this.#onMemoryLimit);
  }

  unref(): void {
    const process = this.launch.process;
    process.unref?.();
    (process.stdin as { unref?: () => void } | null | undefined)?.unref?.();
    (process.stdout as { unref?: () => void } | null | undefined)?.unref?.();
    (process.stderr as { unref?: () => void } | null | undefined)?.unref?.();
  }

  ref(): void {
    const process = this.launch.process;
    process.ref?.();
    (process.stdin as { ref?: () => void } | null | undefined)?.ref?.();
    (process.stdout as { ref?: () => void } | null | undefined)?.ref?.();
    (process.stderr as { ref?: () => void } | null | undefined)?.ref?.();
  }

  async #stop(
    options: ProviderProcessStopOptions,
  ): Promise<ProviderProcessStopResult> {
    if (this.launch.ownsProcessLifetime) {
      this.ref();
      this.limitAdditionalOutputBytes(MAX_LATE_OUTPUT_BYTES);
    }
    let completed = false;
    try {
      const result = await this.#stopWithin(options);
      completed = result.status !== "incomplete";
      if (completed && result.status !== "not-owned" && !this.#outputClosed) {
        if (!(await this.waitForOutputClose(OUTPUT_CLOSE_GRACE_MS))) {
          this.#outputIncomplete = true;
          this.unref();
        }
      }
      if (!completed) this.unref();
      return result;
    } finally {
      if (completed) this.dispose();
    }
  }

  async #stopWithin(
    options: ProviderProcessStopOptions,
  ): Promise<ProviderProcessStopResult> {
    try {
      if (!this.launch.ownsProcessLifetime) return { status: "not-owned" };
      await this.#retryInspectionCleanup();
      if (this.#inspectionCleanup.size > 0)
        return this.#inspectionStopFailure(
          [...this.#inspectionCleanup.values()]
            .map(({ cause }) => errorMessage(cause))
            .join("; "),
        );
      if (this.launch.cleanup !== undefined) {
        if (
          options.termination !== undefined &&
          options.cleanupResult === undefined &&
          this.#exitObservation === undefined &&
          this.launch.requestStop?.(options.termination.signal) === true
        )
          await this.waitForExit(options.termination.graceMs);
        const graceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
        const exitObservedBeforeCleanup = this.#exitObservation !== undefined;
        const cleanup = await this.#ownedCleanup(options.cleanupResult);
        if (!cleanup.cleaned) {
          if (exitObservedBeforeCleanup || !(await this.waitForExit(graceMs)))
            return incompleteCleanup(cleanup);
          const settled = await this.launch.cleanup();
          return settled.cleaned
            ? { status: "verified-cleanup" }
            : incompleteCleanup(settled);
        }
        if (await this.waitForExit(graceMs))
          return { status: "verified-cleanup" };
        const retried = await this.launch.cleanup();
        if (!retried.cleaned) return incompleteCleanup(retried);
        if (await this.waitForExit(graceMs))
          return { status: "verified-cleanup" };
        return {
          status: "incomplete",
          reason: "verified process-group cleanup did not stop the launcher",
        };
      }

      if (this.#exitObservation !== undefined)
        return { status: "already-exited" };

      this.#signal("SIGTERM");
      if (
        await this.waitForExit(
          options.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS,
        )
      )
        return { status: "terminated" };
      this.#signal("SIGKILL");
      if (await this.waitForExit(options.killGraceMs ?? DEFAULT_KILL_GRACE_MS))
        return { status: "killed" };
      return {
        status: "incomplete",
        reason: "owned provider process did not exit after SIGKILL",
      };
    } catch (cause: unknown) {
      this.retainInspectionFailure(cause);
      return this.#inspectionStopFailure(
        cause instanceof Error
          ? cause.message
          : "owned provider process cleanup failed",
      );
    }
  }

  #ownedCleanup(
    supplied: ProcessCleanupResult | undefined,
  ): Promise<ProcessCleanupResult> {
    if (supplied !== undefined) return Promise.resolve(supplied);
    const cleanup = this.launch.cleanup;
    return cleanup === undefined
      ? Promise.resolve({
          cleaned: false,
          reason: "owned provider process has no cleanup capability",
        })
      : cleanup();
  }

  #signal(signal: NodeJS.Signals): void {
    if (this.#exitObservation !== undefined) return;
    this.launch.process.kill(signal);
  }

  #attach(stream: Readable | null, name: "stdout" | "stderr"): void {
    if (name === "stdout") {
      stream?.on("data", this.#onStdout);
      stream?.on("error", this.#onStdoutError);
      stream?.on("end", this.#onStdoutEnd);
    } else {
      stream?.on("data", this.#onStderr);
      stream?.on("error", this.#onStderrError);
      stream?.on("end", this.#onStderrEnd);
    }
  }

  #recordStreamError(stream: "stdout" | "stderr", cause: Error): void {
    this.#outputIncomplete = true;
    this.#options.onDiagnostic?.({
      type: "error",
      message: `${stream} stream failed: ${cause.message}`,
      cause,
    });
  }

  #capture(
    stream: "stdout" | "stderr",
    capture: ProcessOutputCapture,
    chunk: Buffer | string,
  ): void {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (stream === "stdout") {
      this.#stdoutMarker?.scan(bytes, this.#stdoutObservedBytes);
      this.#stdoutObservedBytes += bytes.byteLength;
    } else {
      this.#stderrMarker?.scan(bytes, this.#stderrObservedBytes);
      this.#stderrObservedBytes += bytes.byteLength;
    }
    const aggregateRemaining =
      this.#maxAggregateDiagnosticBytes === undefined
        ? bytes.byteLength
        : Math.max(
            0,
            this.#maxAggregateDiagnosticBytes -
              this.#stdout.bytes -
              this.#stderr.bytes,
          );
    const streamLimit = this.#maxStreamDiagnosticBytes?.[stream];
    const streamRemaining =
      streamLimit === undefined
        ? bytes.byteLength
        : Math.max(0, streamLimit - capture.bytes);
    let truncated: boolean;
    if (this.#options.diagnosticRetention === "tail") {
      const limit = Math.min(
        capture.bytes + aggregateRemaining,
        streamLimit ?? Number.MAX_SAFE_INTEGER,
      );
      truncated = capture.appendTail(bytes, limit) > 0;
    } else {
      const retained = Math.min(
        bytes.byteLength,
        aggregateRemaining,
        streamRemaining,
      );
      if (retained > 0) capture.append(bytes.subarray(0, retained));
      truncated = retained < bytes.byteLength;
    }
    if (truncated) this.#diagnosticTruncated = true;
    this.#options.onDiagnostic?.({
      type: "output",
      stream,
      bytes: bytes.byteLength,
      totalBytes:
        stream === "stdout"
          ? this.#stdoutObservedBytes
          : this.#stderrObservedBytes,
      ...(truncated ? { truncated: true } : {}),
    });
  }

  #recordExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#exitObservation !== undefined) return;
    this.#exitObservation = { code, signal };
    this.#exit.notify();
    const onDiagnostic = this.#options.onDiagnostic;
    if (onDiagnostic === undefined) return;
    const raw = this.#captureSnapshotRaw();
    onDiagnostic(
      diagnosticEventWithLazySnapshot({ type: "exit", code, signal }, raw),
    );
  }
}

interface RawRuntimeExhaustion {
  readonly runtime: ManagedRuntime;
  readonly stream: "stdout" | "stderr";
  readonly token: RawProcessOutputToken;
}

interface RawOutputCapture {
  readonly chunks: readonly Buffer[];
  readonly bytes: number;
  readonly observedBytes: number;
}

interface RawProviderProcessSnapshot {
  readonly diagnosticTruncated: boolean;
  readonly stdout: RawOutputCapture;
  readonly stderr: RawOutputCapture;
  readonly exitCode: number | null | undefined;
  readonly signal: NodeJS.Signals | null | undefined;
  readonly memoryLimitReached: boolean;
  readonly stopRequested: boolean;
  readonly outputIncomplete: boolean;
  readonly runtimeExhaustion: RawRuntimeExhaustion | undefined;
}

const materializeRuntimeExhaustion = (
  raw: RawRuntimeExhaustion,
): RuntimeExhaustion =>
  runtimeExhaustion(
    raw.runtime,
    raw.stream,
    materializeProcessOutputToken(raw.token),
  );

const materializeProviderProcessSnapshot = (
  raw: RawProviderProcessSnapshot,
): ProviderProcessSnapshot => ({
  ...(raw.diagnosticTruncated ? { diagnosticTruncated: true } : {}),
  stdout: materializeCapturedOutput(
    raw.stdout.chunks,
    raw.stdout.bytes,
    raw.stdout.observedBytes,
  ),
  stderr: materializeCapturedOutput(
    raw.stderr.chunks,
    raw.stderr.bytes,
    raw.stderr.observedBytes,
  ),
  exitCode: raw.exitCode,
  signal: raw.signal,
  ...(raw.memoryLimitReached ? { memoryLimitReached: true } : {}),
  ...(raw.stopRequested ? { stopRequested: true } : {}),
  ...(raw.outputIncomplete ? { outputIncomplete: true } : {}),
  ...(raw.runtimeExhaustion === undefined
    ? {}
    : {
        runtimeExhaustion: materializeRuntimeExhaustion(raw.runtimeExhaustion),
      }),
});

const diagnosticEventWithLazySnapshot = <
  Event extends { readonly type: "exit" | "output-close" },
>(
  fields: Event,
  raw: RawProviderProcessSnapshot,
): Event & { readonly snapshot: ProviderProcessSnapshot } => {
  let pending: RawProviderProcessSnapshot | undefined = raw;
  let snapshot: ProviderProcessSnapshot | undefined;
  return Object.defineProperty({ ...fields }, "snapshot", {
    enumerable: true,
    get() {
      if (snapshot === undefined) {
        snapshot = materializeProviderProcessSnapshot(pending!);
        pending = undefined;
      }
      return snapshot;
    },
  }) as Event & { readonly snapshot: ProviderProcessSnapshot };
};

const EMPTY_CHUNKS: readonly Buffer[] = [];
const DISCARDED_CHUNK = Buffer.alloc(0);
const EMPTY_OUTPUT_BUFFER = Buffer.alloc(0);

const materializeCapturedOutput = (
  chunks: readonly Buffer[],
  bytes: number,
  observedBytes: number,
): ProviderProcessSnapshot["stdout"] => {
  const buffer =
    chunks.length === 0
      ? EMPTY_OUTPUT_BUFFER
      : chunks.length === 1
        ? chunks[0]!
        : Buffer.concat(chunks, bytes);
  return snapshotOutputBuffer(buffer, observedBytes);
};

const snapshotOutputBuffer = (
  buffer: Buffer,
  observedBytes: number,
): ProviderProcessSnapshot["stdout"] => {
  if (buffer.byteLength === 0) return { text: "", bytes: 0, observedBytes };
  const text = buffer.toString("utf8");
  const invalidUtf8 = !isStrictUtf8(buffer);
  return {
    text,
    bytes: buffer.byteLength,
    observedBytes,
    ...(invalidUtf8 ? { invalidUtf8: true } : {}),
  };
};

class ProcessOutputCapture {
  #chunks: Buffer[] = [];
  #head = 0;
  #headOffset = 0;
  #sharedChunks = false;
  // not-an-allowance: retained length of a tail buffer that drops its front past the limit instead of refusing input.
  #bytes = 0;
  #start = 0;

  get bytes(): number {
    return this.#bytes;
  }

  #activeChunks(): Buffer[] {
    if (this.#head === 0 && this.#headOffset === 0) return this.#chunks;
    const active = this.#chunks.slice(this.#head);
    if (active.length > 0 && this.#headOffset > 0)
      active[0] = active[0]!.subarray(this.#headOffset);
    return active;
  }

  #mutableChunks(): Buffer[] {
    if (this.#sharedChunks) {
      this.#chunks = this.#chunks.slice();
      this.#sharedChunks = false;
    }
    return this.#chunks;
  }

  reset(): void {
    if (this.#sharedChunks) {
      this.#chunks = [];
      this.#sharedChunks = false;
    } else {
      this.#chunks.length = 0;
    }
    this.#head = 0;
    this.#headOffset = 0;
    this.#bytes = 0;
    this.#start = 0;
  }

  append(chunk: Buffer): void {
    this.#bytes += chunk.byteLength;
    this.#mutableChunks().push(Buffer.from(chunk));
  }

  appendTail(chunk: Buffer, limit: number): number {
    const before = this.#start;
    const kept = chunk.subarray(Math.max(0, chunk.byteLength - limit));
    this.append(kept);
    this.#start += chunk.byteLength - kept.byteLength;
    const cut = kept.byteLength < chunk.byteLength || this.#bytes > limit;
    this.#dropFront(this.#bytes - limit, cut);
    return this.#start - before;
  }

  #dropFront(count: number, cut: boolean): void {
    let remaining = Math.max(0, count);
    while (this.#head < this.#chunks.length) {
      const first = this.#chunks[this.#head]!;
      const available = first.byteLength - this.#headOffset;
      let drop = Math.min(remaining, available);
      while (
        cut &&
        drop < available &&
        ((first[this.#headOffset + drop] ?? 0) & 0xc0) === 0x80
      )
        drop += 1;
      this.#bytes -= drop;
      this.#start += drop;
      remaining -= Math.min(remaining, drop);
      if (drop === available) {
        this.#chunks[this.#head] = DISCARDED_CHUNK;
        this.#head += 1;
        this.#headOffset = 0;
      } else {
        if (drop > 0) this.#headOffset += drop;
        break;
      }
    }
    if (this.#head === this.#chunks.length) {
      if (this.#sharedChunks) {
        this.#chunks = [];
        this.#sharedChunks = false;
      } else {
        this.#chunks.length = 0;
      }
      this.#head = 0;
      this.#headOffset = 0;
    } else if (this.#head >= 64 && this.#head * 2 >= this.#chunks.length) {
      this.#chunks = this.#chunks.slice(this.#head);
      this.#head = 0;
      this.#sharedChunks = false;
    }
  }

  snapshotRaw(observedBytes: number): RawOutputCapture {
    if (this.#head >= this.#chunks.length)
      return { chunks: EMPTY_CHUNKS, bytes: 0, observedBytes };
    if (this.#head > 0 || this.#headOffset > 0) {
      this.#chunks = this.#activeChunks();
      this.#head = 0;
      this.#headOffset = 0;
    }
    this.#sharedChunks = true;
    return {
      chunks: this.#chunks,
      bytes: this.#bytes,
      observedBytes,
    };
  }

  snapshot(observedBytes: number): ProviderProcessSnapshot["stdout"] {
    return materializeCapturedOutput(
      this.#activeChunks(),
      this.#bytes,
      observedBytes,
    );
  }

  snapshotRange(
    start: number,
    end: number,
  ): { stream: ProviderProcessSnapshot["stdout"]; complete: boolean } {
    const retainedEnd = this.#start + this.#bytes;
    const availableEnd = Math.max(this.#start, Math.min(end, retainedEnd));
    const availableStart = Math.min(Math.max(start, this.#start), availableEnd);
    const chunks: Buffer[] = [];
    let offset = this.#start;
    for (let index = this.#head; index < this.#chunks.length; index += 1) {
      const raw = this.#chunks[index]!;
      const chunk =
        index === this.#head && this.#headOffset > 0
          ? raw.subarray(this.#headOffset)
          : raw;
      const chunkEnd = offset + chunk.byteLength;
      const from = Math.max(availableStart, offset);
      const to = Math.min(availableEnd, chunkEnd);
      if (to > from) chunks.push(chunk.subarray(from - offset, to - offset));
      offset = chunkEnd;
      if (offset >= availableEnd) break;
    }
    const buffer = Buffer.concat(chunks, availableEnd - availableStart);
    return {
      stream: snapshotOutputBuffer(buffer, Math.max(0, end - start)),
      complete:
        start === end ||
        (start >= this.#start && start <= retainedEnd && end <= retainedEnd),
    };
  }
}

const waitForSpawn = (child: ChildProcess): Promise<void> =>
  new Promise((resolve, reject) => {
    const onSpawn = (): void => {
      child.off("error", onError);
      resolve();
    };
    const onError = (cause: Error): void => {
      child.off("spawn", onSpawn);
      reject(cause);
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
