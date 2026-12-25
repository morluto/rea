import {
  SamplingReadBatchFailure,
  samplingInspectionFailures,
} from "../process/capture/ProcessSamplingObservation.js";
import {
  ArtifactReaderFailure,
  AnalysisCleanupLease,
} from "../resources/index.js";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import {
  assertProcessOwnershipInspectionActive,
  isProcessOwnershipInspectionCancellation,
  waitForProcessOwnershipInspection,
} from "../process/ProcessInspectionCancellation.js";
import { randomUUID } from "node:crypto";

import {
  checkpointNameRefusal,
  type DesktopSession,
} from "../domain/desktop/desktopCapture.js";
import { ownedCommandResources } from "../process/OwnedCommand.js";
import { cleanupOwnedProcessGroup } from "../process/ProcessOwnership.js";
import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
  type SpawnedOwnedProviderProcess,
  type ProviderProcessInspectionCleanup,
} from "../process/ProviderProcess.js";
import { terminateTokenOwnedProcesses } from "../process/TokenOwnedTermination.js";
import {
  SessionObservations,
  matchesWindowNames,
  observedSession,
  recordWindows,
  sampleOpenFiles,
  sampleProcesses,
  sampleTokenCarriers,
  trackProcess,
} from "./DesktopSessionObservations.js";
import {
  DesktopSessionCleanupError,
  type CheckpointTrigger,
  type DesktopSessionOutcome,
  type DesktopSessionPlan,
  type DesktopWindowObserver,
  type UnresolvedCleanup,
  type WindowSample,
} from "../ports/DesktopApplicationSession.js";

const STDERR_BYTES = 8 * 1024;
const TERMINATION_GRACE_MS = 5_000;

export const runningApplicationWindows = async (
  windows: DesktopWindowObserver,
  names: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<WindowSample> => {
  const sample = await windows.sample(() => false, signal);
  return sample.state === "listed"
    ? {
        state: "listed",
        windows: sample.windows.filter((window) =>
          matchesWindowNames(window, names),
        ),
      }
    : sample;
};

const sampleSession = async (
  plan: DesktopSessionPlan,
  observations: SessionObservations,
  signal: AbortSignal,
): Promise<number | undefined> => {
  await sampleProcesses(observations, signal);
  const sample = await plan.windows.sample(
    (window) => observations.belongs(window),
    signal,
  );
  let applicationWindows: number | undefined;
  if (sample.state === "listed")
    applicationWindows = await recordWindows(
      observations,
      sample.windows,
      signal,
    );
  else observations.unreadableWindowSamples += 1;
  await sampleOpenFiles(observations, plan.roots, signal);
  if (!observations.announced && observations.firstWindowMs !== null) {
    observations.announced = true;
    await plan.report(
      "The application window is open. Send an empty line or `checkpoint <name>` to record its state, or `stop` to finish.",
      { kind: "window_open" },
    );
  }
  return applicationWindows;
};

const checkpointNow = (
  plan: DesktopSessionPlan,
  observations: SessionObservations,
  name: string,
  trigger: CheckpointTrigger,
  atMs = observations.now(),
): Promise<void> =>
  plan.checkpoint(name, trigger, atMs, {
    openedFiles: new Set(observations.openedFiles.keys()),
    titles: [...observations.windows.values()]
      .filter((window) => window.application)
      .flatMap((window) => window.titles),
  });

const requestCheckpoint = async (
  plan: DesktopSessionPlan,
  observations: SessionObservations,
  name: string | undefined,
  taken: Set<string>,
): Promise<void> => {
  const refusal = checkpointNameRefusal(name, taken);
  if (refusal !== undefined) {
    await plan.report(`${refusal} No checkpoint was recorded.`, {
      kind: "checkpoint_refused",
      name: name ?? "",
      reason: refusal,
    });
    return;
  }
  const atMs = observations.now();
  let chosen = name;
  if (chosen === undefined) {
    const base = `checkpoint-${String(atMs)}`;
    chosen = base;
    for (let suffix = 2; taken.has(chosen); suffix += 1)
      chosen = `${base}-${String(suffix)}`;
  }
  taken.add(chosen);
  await checkpointNow(plan, observations, chosen, "request", atMs);
};

const noStartedProcessLeft = async (
  observations: SessionObservations,
  signal: AbortSignal,
): Promise<boolean> =>
  observations.liveProcessIds(true).length === 0 &&
  (await sampleTokenCarriers(observations, signal)) &&
  observations.liveProcessIds(true).length === 0;

const watch = async (
  plan: DesktopSessionPlan,
  observations: SessionObservations,
  supervisor: ProviderProcessSupervisor,
  signal: AbortSignal,
): Promise<DesktopSession["end_reason"]> => {
  let quietSamples = 0;
  const taken = new Set<string>();
  for (;;) {
    assertProcessOwnershipInspectionActive(signal);
    if (observations.now() >= plan.maxDurationMs) return "time_limit";
    const request = plan.nextRequest();
    if (request?.kind === "stop") return "stop_requested";
    if (request !== undefined)
      await requestCheckpoint(plan, observations, request.name, taken);
    const applicationWindows = await sampleSession(plan, observations, signal);
    const quiet =
      supervisor.observedExit() !== undefined &&
      applicationWindows === 0 &&
      (await noStartedProcessLeft(observations, signal));
    quietSamples = quiet ? quietSamples + 1 : 0;
    if (quietSamples >= 2) return "application_exited";
    await waitForProcessOwnershipInspection(plan.pollIntervalMs, signal);
  }
};

interface SessionRelease {
  readonly cleanup: DesktopSession["cleanup"];
  readonly inspectionCleanup?: ProviderProcessInspectionCleanup;
}

const release = async (
  spawned: SpawnedOwnedProviderProcess,
  supervisor: ProviderProcessSupervisor,
): Promise<SessionRelease> => {
  const inspected = await supervisor.retryInspectionCleanup();
  let launchGroupSignalled = false;
  if (inspected.ok) {
    const termination = await terminateTokenOwnedProcesses(
      spawned.ownership,
      TERMINATION_GRACE_MS,
    );
    launchGroupSignalled = termination.ok
      ? termination.value.launchGroupSignalled
      : termination.error.launchGroupSignalled;
    if (!termination.ok)
      supervisor.retainInspectionFailure(termination.error.cause);
  }
  if (!launchGroupSignalled && supervisor.observedExit() === undefined) {
    spawned.process.kill("SIGTERM");
    await supervisor.waitForExit(TERMINATION_GRACE_MS);
  }
  let stopped = await supervisor.stop();
  let inspectionCleanup = inspected.ok
    ? stopped.status === "incomplete"
      ? stopped.inspectionCleanup
      : undefined
    : inspected.error;
  if (stopped.status === "incomplete") {
    stopped = await supervisor.stop();
    if (inspectionCleanup === undefined && stopped.status === "incomplete")
      inspectionCleanup = stopped.inspectionCleanup;
  }
  return {
    cleanup:
      stopped.status === "incomplete"
        ? { verified: false, reason: stopped.reason }
        : { verified: true, reason: null },
    ...(inspectionCleanup === undefined ? {} : { inspectionCleanup }),
  };
};

const unreleased = (
  spawned: SpawnedOwnedProviderProcess,
  supervisor: ProviderProcessSupervisor,
  result: SessionRelease,
): UnresolvedCleanup | undefined =>
  result.cleanup.verified
    ? undefined
    : {
        reason: result.cleanup.reason ?? "cleanup was not verified",
        ...(result.inspectionCleanup === undefined
          ? {}
          : { inspectionCleanup: result.inspectionCleanup }),
        leases: [
          new AnalysisCleanupLease(async () => {
            const stopped = await supervisor.stop();
            if (stopped.status === "incomplete")
              throw new Error(stopped.reason);
          }, ownedCommandResources(spawned.ownership)),
        ],
      };

/**
 * The caller's environment without the agent environment's own variables,
 * such as its control token: agentenv launches the exported app without
 * them, and the app must not hold a credential to the computer it runs on.
 * glibc writes a fatal error, such as an abort's reason, to stderr rather
 * than the terminal, so a failed launch reports it.
 */
const applicationEnvironment = (
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(environment).filter(
      ([name]) => !name.startsWith("AGENTENV_"),
    ),
  ),
  LIBC_FATAL_STDERR_: "1",
});

const launch = async (
  plan: DesktopSessionPlan,
  runId: string,
  signal: AbortSignal,
) => {
  const argv =
    plan.envProgramIndex === undefined
      ? plan.argv
      : plan.argv.toSpliced(
          plan.envProgramIndex,
          0,
          `REA_PROCESS_RUN_ID=${runId}`,
        );
  const [command, ...arguments_] = argv;
  const spawned = await spawnOwnedProviderProcess({
    command: command ?? "",
    arguments: arguments_,
    runId,
    expectedCommand: null,
    cwd: plan.workingDirectory,
    hostEnvironment: applicationEnvironment(plan.environment),
    sweepTokenOwnedProcesses: true,
    signal,
  });
  const supervisor = new ProviderProcessSupervisor(
    {
      ...spawned,
      ownsProcessLifetime: true,
      cleanup:
        spawned.cleanup ?? (() => cleanupOwnedProcessGroup(spawned.ownership)),
    },
    {
      maxDiagnosticBytes: { stdout: 0, stderr: STDERR_BYTES },
      diagnosticRetention: "tail",
    },
  );
  return { spawned, supervisor };
};

export const runDesktopSession = async (
  plan: DesktopSessionPlan,
): Promise<DesktopSessionOutcome> => {
  const signal = plan.signal ?? new AbortController().signal;
  const runId = randomUUID();
  const startedAt = new Date();
  const startedMs = performance.now();
  const { spawned, supervisor } = await launch(plan, runId, signal);
  const observations = new SessionObservations(
    startedMs,
    { runId, launchPid: spawned.ownership.leaderPid },
    plan.windowMatching,
  );
  let endReason: DesktopSession["end_reason"];
  let releaseResult: SessionRelease;
  let released: Promise<SessionRelease> | undefined;
  const releaseOnce = () => (released ??= release(spawned, supervisor));
  try {
    await trackProcess(observations, spawned.ownership.leaderPid, signal);
    endReason = await watch(plan, observations, supervisor, signal);
    if (endReason !== "application_exited")
      await checkpointNow(
        plan,
        observations,
        endReason === "stop_requested" ? "stop" : "time-limit",
        "stop",
      );
    releaseResult = await releaseOnce();
    assertProcessOwnershipInspectionActive(signal);
    await checkpointNow(plan, observations, "exit", "exit");
    assertProcessOwnershipInspectionActive(signal);
  } catch (cause: unknown) {
    const inspections = samplingInspectionFailures(cause);
    for (const inspection of inspections)
      supervisor.retainInspectionFailure(inspection);
    const cancelled =
      cause instanceof AnalysisCancelledError ||
      (cause instanceof ArtifactReaderFailure &&
        cause.reason === "cancelled") ||
      isProcessOwnershipInspectionCancellation(cause) ||
      (cause instanceof SamplingReadBatchFailure &&
        cause.otherFailures.length === 0 &&
        inspections.length > 0 &&
        inspections.every(isProcessOwnershipInspectionCancellation));
    releaseResult = await releaseOnce();
    if (!cancelled) {
      const left = unreleased(spawned, supervisor, releaseResult);
      if (left === undefined) throw cause;
      throw new DesktopSessionCleanupError(cause, left);
    }
    endReason = "cancelled";
  }
  const snapshot = supervisor.snapshot();
  const exit = supervisor.observedExit();
  const session: DesktopSession = {
    started_at: startedAt.toISOString(),
    duration_ms: observations.now(),
    end_reason: endReason,
    launch_pid: spawned.ownership.leaderPid,
    exit: exit === undefined ? null : { code: exit.code, signal: exit.signal },
    ...observedSession(observations),
    stderr: snapshot.stderr.text,
    stderr_truncated: snapshot.stderr.bytes < snapshot.stderr.observedBytes,
    cleanup: releaseResult.cleanup,
  };
  return {
    session,
    unreleased: unreleased(spawned, supervisor, releaseResult),
    unreadableWindowSamples: observations.unreadableWindowSamples,
  };
};
