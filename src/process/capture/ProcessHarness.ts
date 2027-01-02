import { ProcessAdmissionError } from "../ProcessAdmissionError.js";
import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import type { IPty } from "@lydell/node-pty";
import type { ProcessCapture } from "../../domain/process/processCaptureParsing.js";
import type { ProcessScenario } from "../../domain/process/processScenario.js";
import { parseProcessCapture } from "../../domain/process/processCaptureParsing.js";
import { err, ok, type Result } from "../../domain/result.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  createProcessTerminalFinalizer,
  retainTerminalObservationFailure,
} from "./ProcessTerminalObservation.js";
import { analysisErrorWithCleanupDependencies } from "../../domain/analysisErrorCleanup.js";
import {
  captureInspectionFailures,
  describeProcessCaptureExecutionFailure,
  ProcessCaptureError,
  ProcessCaptureInspectionFailure,
  retainCaptureInspectionCancellations,
  normalizeCaptureFailure,
  processCaptureCancelled,
} from "./ProcessCaptureError.js";
import type {
  InteractionEvent,
  UnverifiedProcessCapture,
  ProcessCaptureEventJournalEntry,
  ProcessSample,
  RecordProcessCaptureEvent,
  TerminalFrame,
  ProcessCaptureRootProcess,
} from "../../domain/process/processCapture.js";
import {
  ProcessTreeCapture,
  type StartProcessObserver,
} from "./ProcessTreeCapture.js";
import { createTerminalExitLatch } from "./TerminalExitLatch.js";
import { startProcessSampler } from "./ProcessSampling.js";
import { AbortedWait, waitForAbortable } from "../AbortablePromise.js";
import {
  snapshotRoots,
  ProcessCaptureSnapshotFailure,
} from "./FilesystemSnapshot.js";
import { TerminalRenderer } from "./TerminalRenderer.js";
import { createProcessSensitiveOutput } from "./ProcessSensitiveOutput.js";
import type { ProcessTimer } from "./ProcessTimer.js";
import {
  createBoundedProcessTextNormalizer,
  createProcessIdentifierLookup,
  type BoundedProcessTextNormalization,
} from "./ProcessNormalization.js";
import { selectCapturedProcessGroupIds } from "../ProcessOwnershipProcessTree.js";
import {
  awaitTerminalExit,
  buildCaptureResult,
  cleanupReportFailure,
  captureTerminalFrames,
  createProcessCaptureObservationBuffer,
  createRunManifest,
  observeLaunchedExecutable,
  observeSelectedExecutable,
  observeSettlement,
  prepareProcessCapture,
  resolveProcessResult,
  processCaptureCleanupFacts,
  settleProcessCaptureJournal,
  type ProcessCaptureCleanupHost,
  type ProcessCaptureObservationBuffer,
  type PendingProcessCapture,
  describeUnverifiedCause,
  type ProcessCaptureResourceCleanupOptions,
  ProcessCaptureResourceScope,
  captureExitObservation,
} from "./ProcessCaptureLifecycle.js";
import {
  assertNotCancelled,
  resolveProcessScenarioRuntimePaths,
} from "./ProcessScenarioRuntimeValidation.js";
import {
  createProcessCaptureJournal,
  scheduleScenarioInteractions,
} from "./ProcessCaptureJournal.js";
import { makeProcessCaptureEnvironment } from "./ProcessCaptureEnvironment.js";
import { classifyFilesystemEffects } from "./ProcessFilesystemEffects.js";
import {
  loadProcessCapturePty,
  processCaptureHostRefusal,
} from "./ProcessCaptureCapability.js";
import {
  createProcessCaptureProgressTracker,
  type ProcessCaptureProgress,
  type ProcessCaptureProgressCounts,
  type ProcessCaptureProgressDisposition,
  type ProcessCaptureProgressTracker,
} from "./ProcessCaptureProgress.js";
import type { ProcessOwnershipBaseline } from "../ProcessOwnership.js";
import { ProcessOwnershipEvidenceOwner } from "../ProcessOwnershipEvidence.js";
import {
  observeProcessStartIdentity,
  signalProcessWithStartIdentity,
} from "../ProcessOwnershipObservation.js";
import { monotonicProcessCaptureClock } from "./ProcessCaptureClock.js";

interface StartedCaptureRuntime {
  readonly renderer: TerminalRenderer;
  readonly terminal: IPty;
  readonly onExit: IPty["onExit"];
  readonly started: number;
  readonly startedAt: Date;
  readonly executableIdentity: ReturnType<typeof observeLaunchedExecutable>;
  readonly lastOutput: () => number;
  readonly terminalObservation: ReturnType<
    typeof createProcessTerminalFinalizer
  >;
  readonly stopSampler: ReturnType<typeof startProcessSampler>;
  readonly ownershipEvidence: ProcessOwnershipEvidenceOwner;
  readonly rootIdentity: Promise<RetainedRootIdentity>;
  readonly rootSignaller: RootSignaller;
}

export interface RootSignaller {
  readonly signal: (signal: "SIGTERM" | "SIGKILL") => Promise<{
    readonly delivery: "signaled" | "gone" | "identity-changed" | "unverified";
    readonly reason?: string | undefined;
  }>;
  readonly settled: () => Promise<readonly ProcessCaptureInspectionFailure[]>;
}

export interface FinalizationHost {
  readonly observe: typeof observeProcessStartIdentity;
  readonly signal: typeof signalProcessWithStartIdentity;
}

export type RetainedRootIdentity =
  | { readonly state: "identity"; readonly identity: string }
  | { readonly state: "gone" }
  | {
      readonly state: "unverified";
      readonly reason: string;
      readonly inspectionFailure?: ProcessCaptureInspectionFailure;
    };

export const retainRootIdentity = (
  pid: number,
  runId: string,
  observe: FinalizationHost["observe"] = (rootPid) =>
    observeProcessStartIdentity(rootPid, undefined, runId),
): Promise<RetainedRootIdentity> =>
  observe(pid).then(
    (observation) =>
      observation === undefined
        ? ({ state: "gone" } as const)
        : observation.state === "readable"
          ? ({ state: "identity", identity: observation.identity } as const)
          : ({
              state: "unverified",
              reason:
                observation.reason.trim() === ""
                  ? "start identity is unavailable without a diagnostic"
                  : observation.reason,
            } as const),
    (cause: unknown) => {
      const [inspectionFailure] = captureInspectionFailures(
        normalizeCaptureFailure(cause),
      );
      return {
        state: "unverified",
        reason: describeUnverifiedCause(
          cause,
          "start identity inspection failed without a message",
        ),
        ...(inspectionFailure === undefined ? {} : { inspectionFailure }),
      } as const;
    },
  );

export const retainRootSignaller = (
  pid: number,
  retained: Promise<RetainedRootIdentity>,
  signalProcess: FinalizationHost["signal"] = signalProcessWithStartIdentity,
): RootSignaller => {
  const deliveries = new Set<Promise<unknown>>();
  const inspectionFailures: ProcessCaptureInspectionFailure[] = [];
  const deliver: RootSignaller["signal"] = async (signal) => {
    const identity = await retained;
    if (identity.state === "unverified")
      return { delivery: "unverified", reason: identity.reason };
    if (identity.state === "gone") return { delivery: "gone" };
    try {
      const delivery = await signalProcess(pid, identity.identity, signal);
      return delivery === "unverified"
        ? {
            delivery,
            reason:
              "start identity could not be verified or the signal call failed",
          }
        : { delivery };
    } catch (cause: unknown) {
      inspectionFailures.push(
        ...captureInspectionFailures(normalizeCaptureFailure(cause)),
      );
      return {
        delivery: "unverified",
        reason: describeUnverifiedCause(
          cause,
          "signal delivery failed without a message",
        ),
      };
    }
  };
  return {
    signal: (signal) => {
      const delivery = deliver(signal);
      deliveries.add(delivery);
      void delivery.finally(() => deliveries.delete(delivery));
      return delivery;
    },
    settled: async () => {
      while (deliveries.size > 0) await Promise.allSettled(deliveries);
      return inspectionFailures.splice(0);
    },
  };
};

export const capturedRootProcess = (
  pid: number,
  identity: RetainedRootIdentity,
  pidsNormalized: boolean,
): ProcessCaptureRootProcess =>
  pidsNormalized
    ? { state: "withheld-by-caller" }
    : identity.state === "identity"
      ? { state: "observed", pid, start_time: identity.identity }
      : {
          state: "unknown",
          reason:
            identity.state === "gone"
              ? "the root process exited before its start identity was read"
              : identity.reason,
        };

const closeProcessTree = async (
  processTree: ProcessTreeCapture,
  observations: ProcessCaptureObservationBuffer | undefined,
  resourceScope: ProcessCaptureResourceScope,
): Promise<ProcessCaptureError | undefined> => {
  const value = await processTree.finish(true);
  if (observations !== undefined)
    observations.process_tree = { state: "available", value };
  const failure = await processTree.close();
  if (processTree.retainedLease !== undefined)
    resourceScope.retain(processTree.retainedLease);
  return failure;
};

const cleanupFailedStartup = async (options: {
  readonly cause: unknown;
  readonly timers: Set<ProcessTimer>;
  readonly terminal: IPty | undefined;
  readonly renderer: TerminalRenderer | undefined;
  readonly terminalObservation:
    | ReturnType<typeof createProcessTerminalFinalizer>
    | undefined;
  readonly runId: string;
  readonly captureBaseline: ProcessOwnershipBaseline;
  readonly ownershipEvidence: ProcessOwnershipEvidenceOwner;
  readonly scenario: ProcessScenario;
  readonly cleanupHost?: ProcessCaptureCleanupHost;
  readonly observations?: ProcessCaptureObservationBuffer;
  readonly temporaryRoot: string;
  readonly resourceScope: ProcessCaptureResourceScope;
  readonly inspectionFailures: Set<ProcessCaptureInspectionFailure>;
  readonly processTree: ProcessTreeCapture;
}): Promise<never> => {
  const observerFailure = await closeProcessTree(
    options.processTree,
    options.observations,
    options.resourceScope,
  );
  const sampledProcessGroupIds =
    options.terminal !== undefined &&
    options.observations?.process_samples.state === "available"
      ? selectCapturedProcessGroupIds(
          options.terminal.pid,
          options.observations.process_samples.value,
        ).filter((groupId) => groupId !== options.terminal?.pid)
      : undefined;
  const cleanupOptions: ProcessCaptureResourceCleanupOptions = {
    timers: options.timers,
    terminal: options.terminal,
    renderer: options.terminalObservation ?? options.renderer,
    runId: options.runId,
    captureBaseline: options.captureBaseline,
    ownershipEvidence: options.ownershipEvidence,
    inspectionFailures: [...options.inspectionFailures],
    ...(sampledProcessGroupIds === undefined ? {} : { sampledProcessGroupIds }),
    temporaryRoot: options.temporaryRoot,
    ...(options.cleanupHost === undefined ? {} : { host: options.cleanupHost }),
  };
  const cleanupOutcome = await options.resourceScope.release(cleanupOptions);
  let cause =
    observerFailure === undefined
      ? options.cause
      : retainSecondaryInspectionFailure(
          options.cause,
          observerFailure,
          options.resourceScope,
          options.inspectionFailures,
        );
  if (options.terminalObservation !== undefined) {
    const terminal = await options.terminalObservation.complete();
    if (!terminal.ok)
      cause = retainTerminalObservationFailure(cause, terminal.error);
  }
  const cleanupFailure = cleanupReportFailure(cleanupOutcome.report);
  if (cleanupFailure !== undefined) {
    resolveProcessResult(
      undefined,
      cause,
      cleanupOutcome,
      options.observations,
      {
        scenario: options.scenario,
        ...(options.terminal === undefined
          ? {}
          : { rootPid: options.terminal.pid }),
        eventPids: options.processTree.pids,
      },
    );
  }
  throw cause;
};

const createTerminalRenderer = (
  scenario: ProcessScenario,
  normalizeText: (
    value: string,
    maxBytes: number,
  ) => BoundedProcessTextNormalization,
  recordEvent: RecordProcessCaptureEvent,
): TerminalRenderer =>
  new TerminalRenderer({
    columns: scenario.terminal.columns,
    rows: scenario.terminal.rows,
    scrollback: scenario.terminal.scrollback,
    maxBytes: scenario.limits.output_bytes,
    normalize: normalizeText,
    recordEvent,
  });

interface StartCaptureRuntimeOptions {
  readonly processTree: ProcessTreeCapture;
  readonly startObserver?: StartProcessObserver | undefined;
  readonly scenario: ProcessScenario;
  readonly hostEnvironment: Readonly<Record<string, string | undefined>>;
  readonly hostPlatform: NodeJS.Platform;
  readonly temporaryRoot: string;
  readonly runId: string;
  readonly ownershipBaseline: ProcessOwnershipBaseline;
  readonly ownershipEvidence: ProcessOwnershipEvidenceOwner;
  readonly cleanupHost?: ProcessCaptureCleanupHost;
  readonly resourceScope: ProcessCaptureResourceScope;
  readonly inspectionFailures: Set<ProcessCaptureInspectionFailure>;
  readonly observationBuffer: ProcessCaptureObservationBuffer;
  readonly onSpawn: (pid: number) => void;
  readonly frames: TerminalFrame[];
  readonly samples: ProcessSample[];
  readonly interactions: InteractionEvent[];
  readonly timers: Set<ProcessTimer>;
  readonly dispatchedEventIndexes: Set<number>;
  readonly recordEvent: RecordProcessCaptureEvent;
  readonly signal?: AbortSignal;
  readonly finalizationHost?: FinalizationHost;
}

const startCaptureRuntime = async (
  options: StartCaptureRuntimeOptions,
): Promise<StartedCaptureRuntime> => {
  const { scenario } = options;
  const { ownershipEvidence } = options;
  let renderer: TerminalRenderer | undefined;
  let terminal: IPty | undefined;
  let terminalObservation:
    | ReturnType<typeof createProcessTerminalFinalizer>
    | undefined;
  let stopSampler: ReturnType<typeof startProcessSampler> | undefined;
  let rootIdentity: Promise<RetainedRootIdentity> | undefined;
  try {
    const privacy = createProcessSensitiveOutput(scenario);
    if (!privacy.ok) throw privacy.error;
    const sensitiveOutput = privacy.value;
    const backend = await loadProcessCapturePty();
    if (!backend.ok) throw backend.error;
    const { spawn } = backend.value;
    const selectedExecutable = await observeSelectedExecutable(
      scenario.executable,
      options.signal,
      undefined,
      options.resourceScope,
    );
    await options.processTree.prepare({
      platform: options.hostPlatform,
      temporaryRoot: options.temporaryRoot,
      signal: options.signal,
      start: options.startObserver,
    });
    let startedAt = new Date();
    let started = monotonicProcessCaptureClock();
    const identifiers = createProcessIdentifierLookup(
      options.samples,
      () => terminal?.pid ?? -1,
      options.processTree.pids,
    );
    const normalizeText = createBoundedProcessTextNormalizer(
      scenario,
      options.temporaryRoot,
      identifiers,
    );
    renderer = createTerminalRenderer(
      scenario,
      sensitiveOutput === undefined
        ? normalizeText
        : (value, maxBytes) => {
            const normalized = normalizeText(value, maxBytes);
            if (normalized.state === "over_budget") return normalized;
            const safe = sensitiveOutput.project([normalized.value]);
            if (!safe.ok) throw safe.error;
            const text = safe.value[0] ?? "";
            return {
              ...normalized,
              value: text,
              utf8Bytes: Buffer.byteLength(text),
            };
          },
      options.recordEvent,
    );
    assertNotCancelled(options.signal);
    const launch = options.processTree.launchObserver?.launch(
      scenario.executable,
      scenario.arguments,
    ) ?? {
      executable: scenario.executable,
      arguments: scenario.arguments,
    };
    terminal = spawn(launch.executable, [...launch.arguments], {
      cwd: scenario.working_directory,
      env: makeProcessCaptureEnvironment(options),
      cols: scenario.terminal.columns,
      rows: scenario.terminal.rows,
      name: "xterm-256color",
    });
    const spawned = terminal;
    const onExit: IPty["onExit"] =
      options.processTree.launchObserver === undefined
        ? (listener) => spawned.onExit(listener)
        : createTerminalExitLatch(spawned);
    options.onSpawn(terminal.pid);
    options.observationBuffer.target_pid = {
      state: "available",
      value: scenario.normalization.pids ? 1 : terminal.pid,
    };
    if (options.processTree.launchObserver !== undefined) {
      await options.processTree.attach(terminal.pid, options.signal);
      startedAt = new Date();
      started = monotonicProcessCaptureClock();
    }
    let lastOutput = started;
    const terminalRetention = captureTerminalFrames({
      ...options,
      terminal,
      started,
      onOutput: () => (lastOutput = monotonicProcessCaptureClock()),
      renderer,
      normalizeText,
      identifiers,
      ...(sensitiveOutput === undefined
        ? {}
        : {
            sensitiveOutput,
            onSensitiveOutputFailure: () => {
              options.observationBuffer.frames = {
                state: "unavailable",
                reason:
                  "Sensitive terminal projection failed; terminal text was withheld.",
              };
            },
          }),
    });
    terminalObservation = createProcessTerminalFinalizer(
      renderer,
      terminalRetention,
      options.observationBuffer,
    );
    scheduleScenarioInteractions({
      ...options,
      getTerminal: () => terminal,
      renderer,
      started,
    });
    await options.processTree.release(terminal.pid, options.signal);
    const executableIdentity = observeLaunchedExecutable(
      scenario.executable,
      selectedExecutable,
    );
    rootIdentity = retainRootIdentity(
      terminal.pid,
      options.runId,
      options.finalizationHost?.observe,
    );
    stopSampler = startProcessSampler({
      rootPid: terminal.pid,
      runId: options.runId,
      platform: options.hostPlatform,
      started,
      limit: scenario.limits.processes,
      samples: options.samples,
      recordEvent: options.recordEvent,
      resourceScope: options.resourceScope,
    });
    return {
      renderer,
      terminal,
      onExit,
      ownershipEvidence,
      started,
      startedAt,
      executableIdentity,
      lastOutput: () => lastOutput,
      terminalObservation,
      stopSampler,
      rootIdentity,
      rootSignaller: retainRootSignaller(
        terminal.pid,
        rootIdentity,
        options.finalizationHost?.signal,
      ),
    };
  } catch (cause: unknown) {
    for (const timer of options.timers) timer.cancel();
    let failure = retainRunInspectionFailures(
      cause,
      options.resourceScope,
      options.inspectionFailures,
    );
    try {
      await stopSampler?.();
    } catch (samplingCause: unknown) {
      failure = retainSecondaryInspectionFailure(
        failure,
        samplingCause,
        options.resourceScope,
        options.inspectionFailures,
      );
    }
    failure = retainRootIdentityFailure(
      failure,
      await rootIdentity,
      options.resourceScope,
      options.inspectionFailures,
    );
    return cleanupFailedStartup({
      cause: failure,
      timers: options.timers,
      terminal,
      renderer,
      terminalObservation,
      runId: options.runId,
      captureBaseline: options.ownershipBaseline,
      ownershipEvidence,
      scenario,
      ...(options.cleanupHost === undefined
        ? {}
        : { cleanupHost: options.cleanupHost }),
      observations: options.observationBuffer,
      temporaryRoot: options.temporaryRoot,
      resourceScope: options.resourceScope,
      inspectionFailures: options.inspectionFailures,
      processTree: options.processTree,
    });
  }
};

const retainRunInspectionFailures = (
  cause: unknown,
  resources: ProcessCaptureResourceScope,
  inspections: Set<ProcessCaptureInspectionFailure>,
): unknown => {
  const failure = normalizeCaptureFailure(cause);
  for (const inspection of captureInspectionFailures(failure)) {
    resources.retainInspectionFailure(inspection);
    inspections.add(inspection);
  }
  return failure;
};

const retainRootIdentityFailure = (
  primary: unknown,
  identity: RetainedRootIdentity | undefined,
  resources: ProcessCaptureResourceScope,
  inspections: Set<ProcessCaptureInspectionFailure>,
): unknown =>
  identity?.state === "unverified" && identity.inspectionFailure !== undefined
    ? retainSecondaryInspectionFailure(
        primary,
        identity.inspectionFailure,
        resources,
        inspections,
      )
    : primary;

const retainSecondaryInspectionFailure = (
  primary: unknown,
  cause: unknown,
  resources: ProcessCaptureResourceScope,
  inspections: Set<ProcessCaptureInspectionFailure>,
): unknown => {
  const failure = retainRunInspectionFailures(cause, resources, inspections);
  if (failure instanceof AnalysisError)
    for (const inspection of captureInspectionFailures(failure))
      retainCaptureInspectionCancellations(failure, inspection);
  if (primary === undefined || primary === failure) return failure;
  const error =
    primary instanceof AnalysisError
      ? primary
      : new ProcessCaptureError("process capture failed", { cause: primary });
  const secondary =
    failure instanceof AnalysisError
      ? failure
      : new ProcessCaptureError("process sampling failed", { cause: failure });
  for (const inspection of captureInspectionFailures(failure))
    retainCaptureInspectionCancellations(error, inspection);
  if (error.secondaryFailures.includes(secondary)) return error;
  if (secondary.cleanupIncomplete)
    return analysisErrorWithCleanupDependencies(
      error,
      secondary,
      "capture_process",
    ).retainSecondaryFailure(secondary);
  return error.retainSecondaryFailure(secondary);
};

const finishProcessRun = async (options: {
  readonly runtime: StartedCaptureRuntime | undefined;
  readonly timers: Set<ProcessTimer>;
  readonly runId: string;
  readonly captureBaseline: ProcessOwnershipBaseline;
  readonly ownershipEvidence: ProcessOwnershipEvidenceOwner;
  readonly cleanupHost?: ProcessCaptureCleanupHost;
  readonly temporaryRoot: string;
  readonly scenario: ProcessScenario;
  readonly samples: readonly ProcessSample[];
  readonly stopSampler: () => Promise<{ readonly partial: boolean }>;
  readonly capture: PendingProcessCapture | undefined;
  readonly executionFailure: unknown;
  readonly observations?: ProcessCaptureObservationBuffer;
  readonly rootPid?: number;
  readonly processTree: ProcessTreeCapture;
  readonly progress: ProcessCaptureProgressTracker;
  readonly progressCounts: () => ProcessCaptureProgressCounts;
  readonly resourceScope: ProcessCaptureResourceScope;
  readonly inspectionFailures: Set<ProcessCaptureInspectionFailure>;
  readonly signal?: AbortSignal;
}): Promise<ProcessCapture> => {
  options.progress.closeLive();
  for (const timer of options.timers) timer.cancel();
  let { capture, executionFailure } = options;
  try {
    await options.stopSampler();
  } catch (cause: unknown) {
    executionFailure = retainSecondaryInspectionFailure(
      executionFailure,
      cause,
      options.resourceScope,
      options.inspectionFailures,
    );
  }
  executionFailure = retainRootIdentityFailure(
    executionFailure,
    await options.runtime?.rootIdentity,
    options.resourceScope,
    options.inspectionFailures,
  );
  for (const inspection of (await options.runtime?.rootSignaller.settled()) ??
    [])
    executionFailure = retainSecondaryInspectionFailure(
      executionFailure,
      inspection,
      options.resourceScope,
      options.inspectionFailures,
    );
  const observerFailure = await closeProcessTree(
    options.processTree,
    options.observations,
    options.resourceScope,
  );
  if (observerFailure !== undefined)
    executionFailure = retainSecondaryInspectionFailure(
      executionFailure,
      observerFailure,
      options.resourceScope,
      options.inspectionFailures,
    );
  const sampledProcessGroupIds =
    options.runtime === undefined
      ? undefined
      : selectCapturedProcessGroupIds(
          options.runtime.terminal.pid,
          options.samples,
        ).filter((groupId) => groupId !== options.runtime?.terminal.pid);
  const cleanupOptions: ProcessCaptureResourceCleanupOptions = {
    timers: options.timers,
    terminal: options.runtime?.terminal,
    renderer: options.runtime?.terminalObservation,
    runId: options.runId,
    captureBaseline: options.captureBaseline,
    ownershipEvidence: options.ownershipEvidence,
    inspectionFailures: [...options.inspectionFailures],
    ...(sampledProcessGroupIds === undefined ? {} : { sampledProcessGroupIds }),
    temporaryRoot: options.temporaryRoot,
    ...(options.cleanupHost === undefined ? {} : { host: options.cleanupHost }),
  };
  const cleanupOutcome = await options.resourceScope.release(cleanupOptions);
  if (options.runtime !== undefined && capture === undefined) {
    const terminal = await options.runtime.terminalObservation.complete();
    if (!terminal.ok)
      executionFailure = retainTerminalObservationFailure(
        executionFailure,
        terminal.error,
      );
  }
  const cleanup = cleanupOutcome.report;
  if (executionFailure === undefined && options.signal?.aborted)
    executionFailure = processCaptureCancelled(options.signal.reason);
  const observedExit =
    options.observations?.exit.state === "available"
      ? options.observations.exit.value.reason
      : options.capture?.exit.reason;
  await options.progress.report({
    phase: "cleanup",
    counts: options.progressCounts(),
    terminal: true,
    disposition: captureProgressDisposition(observedExit, executionFailure),
    cleanup,
  });
  const cleanupFailure = cleanupReportFailure(cleanup);
  let verifiedCapture: ProcessCapture | undefined;
  if (capture !== undefined && cleanupFailure === undefined) {
    const completedCapture: UnverifiedProcessCapture = {
      ...capture,
      ...processCaptureCleanupFacts(capture, {
        ownedProcessesSignaled: cleanupOutcome.ownedProcessesSignaled,
      }),
      cleanup: {
        owned_process_group: "verified",
        temporary_root: "removed",
      },
    };
    try {
      verifiedCapture = parseProcessCapture(completedCapture);
    } catch (cause: unknown) {
      executionFailure = new ProcessCaptureError(
        `process capture validation failed${cause instanceof Error ? `: ${cause.message}` : ""}`,
        { cause },
      );
    }
  }
  const rootPid = options.runtime?.terminal.pid ?? options.rootPid;
  const partialContext =
    rootPid === undefined
      ? { scenario: options.scenario }
      : {
          scenario: options.scenario,
          rootPid,
          eventPids: options.processTree.pids,
        };
  if (executionFailure === undefined && options.signal?.aborted)
    executionFailure = processCaptureCancelled(options.signal.reason);
  return resolveProcessResult(
    cleanupFailure === undefined ? verifiedCapture : capture,
    executionFailure,
    cleanupOutcome,
    options.observations,
    partialContext,
  );
};

const completeCapture = async (options: {
  readonly processTree: ProcessTreeCapture;
  readonly timers: ReadonlySet<ProcessTimer>;
  readonly scenario: ProcessScenario;
  readonly hostPlatform: NodeJS.Platform;
  readonly runtime: StartedCaptureRuntime;
  readonly runId: string;
  readonly temporaryRoot: string;
  readonly before: Awaited<ReturnType<typeof snapshotRoots>>;
  readonly frames: readonly TerminalFrame[];
  readonly samples: readonly ProcessSample[];
  readonly interactions: readonly InteractionEvent[];
  readonly exit: Extract<
    Awaited<ReturnType<typeof awaitTerminalExit>>,
    { readonly unobserved?: false }
  >;
  readonly signal?: AbortSignal;
  readonly captureSnapshot: typeof snapshotRoots;
  readonly resourceScope: ProcessCaptureResourceScope;
  readonly eventJournal: readonly ProcessCaptureEventJournalEntry[];
  readonly observationBuffer: ProcessCaptureObservationBuffer;
  readonly recordEvent: RecordProcessCaptureEvent;
  readonly onLiveProgress?: () => void;
}): Promise<PendingProcessCapture> => {
  const unavailableReason = (stage: string, cause: unknown): string =>
    `${stage} failed: ${cause instanceof Error ? cause.message : "unknown failure"}`;
  const { runtime, scenario } = options;
  const { reason } = options.exit;
  if (reason === "cancelled")
    throw processCaptureCancelled(options.signal?.reason);
  let settlement: Awaited<ReturnType<typeof observeSettlement>>;
  try {
    settlement = await observeSettlement({
      runId: options.runId,
      processGroupIds: selectCapturedProcessGroupIds(
        runtime.terminal.pid,
        options.samples,
      ),
      ownershipEvidence: runtime.ownershipEvidence,
      settleMs: scenario.settle_ms,
      recordEvent: options.recordEvent,
      platform: options.hostPlatform,
      signal: options.signal,
      onLiveProgress: options.onLiveProgress,
    });
  } catch (cause: unknown) {
    options.observationBuffer.settlement = {
      state: "unavailable",
      reason: unavailableReason("Process settlement observation", cause),
    };
    throw cause;
  }
  options.observationBuffer.settlement = {
    state: "available",
    value: settlement,
  };
  for (const timer of options.timers) timer.cancel();
  const sampling = await runtime.stopSampler();
  const samplingPartial = sampling.partial;
  const processTree = await options.processTree.finish(false);
  await settleProcessCaptureJournal(options.eventJournal);
  assertNotCancelled(options.signal);
  let after: Awaited<ReturnType<typeof snapshotRoots>>;
  try {
    after = await options.captureSnapshot(
      scenario,
      options.signal,
      options.before,
      {
        cleanup: options.resourceScope,
        observerPaths: [options.temporaryRoot],
      },
    );
  } catch (cause: unknown) {
    if (cause instanceof ProcessCaptureSnapshotFailure)
      for (const lease of cause.cleanupLeases)
        options.resourceScope.retain(lease);
    options.observationBuffer.filesystem_snapshots = {
      ...options.observationBuffer.filesystem_snapshots,
      after:
        cause instanceof ProcessCaptureSnapshotFailure &&
        cause.snapshot !== undefined
          ? { state: "available", value: cause.snapshot }
          : {
              state: "unavailable",
              reason: unavailableReason("Final filesystem snapshot", cause),
            },
    };
    throw cause instanceof ProcessCaptureSnapshotFailure
      ? cause.failureForCaller()
      : cause;
  }
  options.observationBuffer.filesystem_snapshots = {
    ...options.observationBuffer.filesystem_snapshots,
    after: {
      state: "available",
      value: after,
    },
  };
  options.recordEvent("filesystem_checkpoints", 1);
  const terminal = await runtime.terminalObservation.complete();
  if (!terminal.ok) throw terminal.error;
  const { renderedFrames, retention } = terminal.value;
  const checkpoints: UnverifiedProcessCapture["filesystem_checkpoints"] = [
    {
      name: "before",
      at_ms: 0,
      files: options.before.files,
      effects: [],
      truncated: options.before.truncated,
    },
    {
      name: "after_settlement",
      at_ms: Math.max(0, monotonicProcessCaptureClock() - runtime.started),
      files: after.files,
      effects: classifyFilesystemEffects(options.before, after),
      truncated: after.truncated,
    },
  ];
  const rootIdentity = await waitForAbortable(
    runtime.rootIdentity,
    options.signal,
  );
  if (rootIdentity instanceof AbortedWait)
    throw processCaptureCancelled(rootIdentity.carried);
  let manifest: Awaited<ReturnType<typeof createRunManifest>>;
  try {
    manifest = await createRunManifest(
      scenario,
      runtime.startedAt,
      new Date(),
      runtime.executableIdentity,
      capturedRootProcess(
        runtime.terminal.pid,
        rootIdentity,
        scenario.normalization.pids,
      ),
      {
        platform: options.hostPlatform,
        architecture: HOST_PLATFORM.architecture,
      },
    );
  } catch (cause: unknown) {
    options.observationBuffer.manifest = {
      state: "unavailable",
      reason: unavailableReason("Capture manifest creation", cause),
    };
    throw cause;
  }
  options.observationBuffer.manifest = { state: "available", value: manifest };
  return buildCaptureResult({
    frames: options.frames,
    exit: { ...options.exit, reason },
    samples: options.samples,
    before: options.before,
    after,
    truncationDetails: {
      ...retention,
      rendered_terminal: runtime.renderer.retention(),
      filesystem_before: options.before.coverage,
      filesystem_after: after.coverage,
      process: sampling.coverage,
    },
    scenario,
    rootPid: runtime.terminal.pid,
    processTree,
    eventPids: options.processTree.pids,
    samplingPartial,
    renderedFrames,
    interactions: options.interactions,
    checkpoints,
    settlement,
    manifest,
    eventJournal: options.eventJournal,
  });
};

const captureProgressDisposition = (
  exitReason: string | undefined,
  executionFailure: unknown,
): ProcessCaptureProgressDisposition => {
  if (
    exitReason === "exited" ||
    exitReason === "timeout" ||
    exitReason === "idle_timeout" ||
    exitReason === "cancelled"
  )
    return exitReason;
  if (
    executionFailure instanceof ProcessCaptureError &&
    executionFailure.reason === "cancelled"
  )
    return "cancelled";
  return "failed";
};

const runProcessScenario = async (
  resourceScope: ProcessCaptureResourceScope,
  scenario: ProcessScenario,
  signal: AbortSignal | undefined,
  hostEnvironment: Readonly<Record<string, string | undefined>>,
  hostPlatform: NodeJS.Platform,
  captureSnapshot: typeof snapshotRoots,
  cleanupHost?: ProcessCaptureCleanupHost,
  progress?: ProcessCaptureProgress,
  finalizationHost?: FinalizationHost,
  startObserver?: StartProcessObserver,
): Promise<ProcessCapture> => {
  const progressTracker = createProcessCaptureProgressTracker(progress);
  const frames: TerminalFrame[] = [];
  const samples: ProcessSample[] = [];
  const interactions: InteractionEvent[] = [];
  const progressCounts = (): ProcessCaptureProgressCounts => ({
    frames: frames.length,
    samples: samples.length,
    interactions: interactions.length,
  });
  const reportRunning = () => {
    void progressTracker.report({ phase: "running", counts: progressCounts() });
  };
  const reportSettling = () => {
    void progressTracker.report({
      phase: "settling",
      counts: progressCounts(),
    });
  };
  let prepared: Awaited<ReturnType<typeof prepareProcessCapture>>;
  try {
    await progressTracker.report({
      phase: "prepare",
      counts: progressCounts(),
    });
    prepared = await prepareProcessCapture(
      scenario,
      signal,
      captureSnapshot,
      undefined,
      resourceScope,
    );
  } catch (cause: unknown) {
    progressTracker.closeLive();
    await progressTracker.report({
      phase: "cleanup",
      counts: progressCounts(),
      terminal: true,
      disposition: captureProgressDisposition(undefined, cause),
      ...(cause instanceof ProcessCaptureError &&
      cause.cleanupReport !== undefined
        ? { cleanup: cause.cleanupReport }
        : {}),
    });
    throw cause;
  }
  const { temporaryRoot, runId, ownershipBaseline, before } = prepared;
  const ownershipEvidence = new ProcessOwnershipEvidenceOwner();
  const inspectionFailures = new Set<ProcessCaptureInspectionFailure>();
  const journal = createProcessCaptureJournal();
  const { entries: eventJournal, recordEvent } = journal;
  recordEvent("filesystem_checkpoints", 0);
  const processTree = new ProcessTreeCapture(scenario, recordEvent);
  const observations = createProcessCaptureObservationBuffer({
    frames,
    interactions,
    samples,
    eventJournal,
    before,
    finalizationEnabled: scenario.finalization_ms > 0,
  });
  let runtime: StartedCaptureRuntime | undefined;
  let actualRootPid: number | undefined;
  const timers = new Set<ProcessTimer>();
  let capture: PendingProcessCapture | undefined;
  let executionFailure: unknown;
  let stopSampler = async () => ({ partial: false });
  const dispatchedEventIndexes = new Set<number>();

  try {
    runtime = await startCaptureRuntime({
      processTree,
      startObserver,
      scenario,
      hostEnvironment,
      hostPlatform,
      temporaryRoot,
      runId,
      ownershipBaseline,
      ownershipEvidence,
      ...(cleanupHost === undefined ? {} : { cleanupHost }),
      resourceScope,
      inspectionFailures,
      observationBuffer: observations,
      onSpawn: (pid) => {
        actualRootPid = pid;
      },
      frames,
      samples,
      interactions,
      timers,
      dispatchedEventIndexes,
      recordEvent,
      ...(signal === undefined ? {} : { signal }),
      ...(finalizationHost === undefined ? {} : { finalizationHost }),
    });
    stopSampler = runtime.stopSampler;
    const exit = await awaitTerminalExit({
      terminal: {
        onExit: runtime.onExit,
        kill: (killSignal) => runtime?.terminal.kill(killSignal),
      },
      scenario,
      started: runtime.started,
      lastOutput: runtime.lastOutput,
      signal,
      signalTarget: runtime.rootSignaller.signal,
      recordFinalization: (finalization) => {
        observations.finalization = { state: "available", value: finalization };
      },
      timers,
      interactions,
      dispatchedEventIndexes,
      recordEvent,
      ...(progress === undefined ? {} : { onLiveProgress: reportRunning }),
    });
    if (exit.unobserved === true) {
      if (exit.finalization !== undefined)
        observations.finalization = {
          state: "available",
          value: exit.finalization,
        };
      observations.exit = {
        state: "unavailable",
        reason: `The captured process exit was not observed because the finalization SIGKILL could not be delivered (initiating reason: ${exit.reason}).`,
      };
      if (exit.reason === "cancelled")
        throw processCaptureCancelled(signal?.reason);
      throw new ProcessAdmissionError("finalization_unobserved");
    }
    if (exit.finalization !== undefined)
      observations.finalization = {
        state: "available",
        value: exit.finalization,
      };
    observations.exit = {
      state: "available",
      value: captureExitObservation(exit),
    };
    capture = await completeCapture({
      processTree,
      timers,
      scenario,
      hostPlatform,
      runtime,
      runId,
      temporaryRoot,
      before,
      frames,
      samples,
      interactions,
      exit,
      eventJournal,
      observationBuffer: observations,
      recordEvent,
      captureSnapshot,
      resourceScope,
      ...(signal === undefined ? {} : { signal }),
      ...(progress === undefined ? {} : { onLiveProgress: reportSettling }),
    });
  } catch (cause: unknown) {
    executionFailure = retainRunInspectionFailures(
      cause,
      resourceScope,
      inspectionFailures,
    );
  }
  return finishProcessRun({
    runtime,
    processTree,
    timers,
    runId,
    captureBaseline: ownershipBaseline,
    ownershipEvidence,
    ...(cleanupHost === undefined ? {} : { cleanupHost }),
    temporaryRoot,
    scenario,
    samples,
    stopSampler,
    capture,
    executionFailure,
    observations,
    ...(actualRootPid === undefined ? {} : { rootPid: actualRootPid }),
    progress: progressTracker,
    progressCounts,
    resourceScope,
    inspectionFailures,
    ...(signal === undefined ? {} : { signal }),
  });
};

export const captureProcessScenario = async (
  scenario: ProcessScenario,
  signal: AbortSignal | undefined,
  platform: NodeJS.Platform,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  captureSnapshot?: typeof snapshotRoots,
  cleanupHost?: ProcessCaptureCleanupHost,
  progress?: ProcessCaptureProgress,
  resourceScope?: ProcessCaptureResourceScope,
  finalizationHost?: FinalizationHost,
  startObserver?: StartProcessObserver,
): Promise<Result<ProcessCapture, ProcessCaptureError | AnalysisError>> => {
  const unsupported = processCaptureHostRefusal(platform);
  if (unsupported !== undefined) return err(unsupported);
  const runResourceScope = resourceScope ?? new ProcessCaptureResourceScope();
  const execute = async (): Promise<
    Result<ProcessCapture, ProcessCaptureError | AnalysisError>
  > => {
    try {
      assertNotCancelled(signal);
      const resolvedScenario = await resolveProcessScenarioRuntimePaths(
        scenario,
        environment,
        platform,
      );
      const capture = await runProcessScenario(
        runResourceScope,
        resolvedScenario,
        signal,
        environment,
        platform,
        captureSnapshot ?? snapshotRoots,
        cleanupHost,
        progress,
        finalizationHost,
        startObserver,
      );
      return ok(capture);
    } catch (cause: unknown) {
      const failure = normalizeCaptureFailure(cause);
      runResourceScope.retainInspectionFailure(failure);
      const executionFailureReason =
        describeProcessCaptureExecutionFailure(cause);
      return err(
        failure instanceof AnalysisError
          ? failure
          : new ProcessCaptureError("process capture failed", {
              cause,
              ...(executionFailureReason === undefined
                ? {}
                : { executionFailure: executionFailureReason }),
            }),
      );
    }
  };
  if (resourceScope !== undefined) {
    try {
      return await resourceScope.run(execute, signal);
    } catch (cause: unknown) {
      const failure = normalizeCaptureFailure(cause);
      runResourceScope.retainInspectionFailure(failure);
      const executionFailure = describeProcessCaptureExecutionFailure(cause);
      return err(
        failure instanceof AnalysisError
          ? failure
          : new ProcessCaptureError("process capture lifecycle failed", {
              cause,
              reason: "cleanup_incomplete",
              cleanup: {
                reason: "process capture lifecycle failed",
                resources: ["process_capture_lifecycle"],
              },
              ...(executionFailure === undefined ? {} : { executionFailure }),
            }),
      );
    }
  }
  const capture = await runResourceScope.run(execute, signal);
  try {
    await runResourceScope.close();
  } catch (cause: unknown) {
    if (!(cause instanceof AnalysisError)) throw cause;
    return err(
      capture.ok
        ? cause
        : capture.error instanceof ProcessCaptureError
          ? capture.error.withFinalization({ cleanupFailure: cause })
          : analysisErrorWithCleanupDependencies(
              capture.error,
              cause,
              "capture_process_scenario",
            ),
    );
  }
  return capture;
};
