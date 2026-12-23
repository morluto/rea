import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import { toolSetupRemediation } from "../domain/toolSetupRemediation.js";
import {
  processInspectionCancellationError,
  retainProcessInspectionCleanup,
} from "../providers/OwnedCommandCleanup.js";
import {
  type ArtifactResourceScope,
  ArtifactReaderFailure,
} from "../resources/index.js";
import {
  selectArtifactCommandPath,
  type ArtifactCommandPath,
} from "../process/ArtifactCommandPath.js";
import {
  FIRMWARE_TOOL_REQUIREMENTS,
  type FirmwareEngineName,
} from "../contracts/firmware/firmwareToolRequirements.js";
import { randomUUID } from "node:crypto";
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute } from "node:path";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
  AnalysisTimeoutError,
  isAborted,
} from "../domain/analysisErrorCore.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { projectAnalysisErrorWithoutCapturedOutput } from "../domain/analysisErrorProjection.js";
import type { FirmwareDeadline } from "./FirmwareDeadline.js";
import {
  firmwareFailureDialect,
  firmwareLimitRecovery,
  type FirmwareFileSizeControl,
  firmwarePhaseInterruption,
  firmwareProcessLimitRecovery,
  firmwareSignalLimitError,
} from "./FirmwareFailures.js";
import { prlimitArgumentVector } from "../process/LinuxResourceLimits.js";
import { cleanupOwnedProcessGroup } from "../process/ProcessOwnership.js";
import {
  spawnOwnedProviderProcess,
  ProviderProcessSupervisor,
  type OwnedProviderProcessSpawnOptions,
  type ProviderProcessSnapshot,
  type SpawnedOwnedProviderProcess,
} from "../process/ProviderProcess.js";
import { extractionReportBytes, FIRMWARE_LIMITS } from "./FirmwareRelease.js";
import { FirmwareFileAccess } from "./FirmwareFiles.js";
import {
  checkFirmwareStagingBudget,
  type FirmwareStagingUsage,
} from "./FirmwareStagingBudget.js";
import { errorMessage } from "../kernel/errorMessage.js";

const MIN_STAGING_POLL_MS = 100;
const MAX_STAGING_POLL_MS = 1_000;

const nextStagingPollDelayMs = (
  currentMs: number,
  checkElapsedMs: number,
  observed: FirmwareStagingUsage,
  previous: FirmwareStagingUsage | undefined,
  budget: { readonly bytes: number; readonly entries: number },
): number => {
  const scanFloorMs = Math.ceil(checkElapsedMs * 4);
  const highUtilization =
    observed.bytes * 4 >= budget.bytes * 3 ||
    observed.entries * 4 >= budget.entries * 3;
  if (highUtilization)
    return Math.min(
      MAX_STAGING_POLL_MS,
      Math.max(MIN_STAGING_POLL_MS, scanFloorMs),
    );
  const idle =
    previous !== undefined &&
    observed.bytes === previous.bytes &&
    observed.entries === previous.entries;
  const candidate = idle ? currentMs * 2 : Math.round(currentMs * 1.5);
  return Math.min(
    MAX_STAGING_POLL_MS,
    Math.max(MIN_STAGING_POLL_MS, candidate, scanFloorMs),
  );
};

export type FirmwareLauncher = (
  options: OwnedProviderProcessSpawnOptions,
) => Promise<SpawnedOwnedProviderProcess>;

export const firmwareToolUnavailable = (
  engine: string,
  operation: string,
  reason: string,
): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError(engine, operation, reason, {
    userMessage: reason,
  });

export const firmwareHostSupported = (platform: NodeJS.Platform): boolean =>
  platform === "linux";

const executableRegularFileRefusal = async (
  accessPath: string,
  statPath: string,
  mode: number,
): Promise<string | undefined> => {
  try {
    await access(accessPath, mode);
    return (await stat(statPath)).isFile()
      ? undefined
      : "Configured path is not a regular file";
  } catch (cause: unknown) {
    return errorMessage(cause);
  }
};

export const resolveFirmwareCommand = async (
  environment: Readonly<Record<string, string | undefined>>,
  engine: FirmwareEngineName,
  operation: string,
  files: FirmwareFileAccess,
  platform: NodeJS.Platform,
  signal?: AbortSignal,
) => {
  const variable = FIRMWARE_TOOL_REQUIREMENTS[engine].commandEnvironment;
  if (!firmwareHostSupported(platform)) {
    const reason = `This firmware integration runs only on Linux; this host is ${platform}`;
    throw new AnalysisCapabilityUnavailableError(engine, operation, reason, {
      userMessage: `${reason}.`,
      remediationAction: `Run ${operation} on a Linux host with ${variable} set; no setting enables it on this host.`,
    });
  }
  const configured = environment[variable];
  if (configured === undefined || !isAbsolute(configured)) {
    const reason = `This integration requires an absolute ${variable} path to the caller-supplied tool`;
    throw new AnalysisCapabilityUnavailableError(engine, operation, reason, {
      userMessage: reason,
      remediationAction: toolSetupRemediation(
        engine,
        `Set ${variable} to the absolute path of ${FIRMWARE_TOOL_REQUIREMENTS[engine].requirement}.`,
      ),
    });
  }
  const selection = await selectArtifactCommandPath(configured, signal).catch(
    (cause: unknown) => {
      if (cause instanceof ArtifactReaderFailure) throw cause;
      throw firmwareToolUnavailable(
        engine,
        operation,
        `${variable} is unavailable: ${errorMessage(cause)}`,
      );
    },
  );
  const command = selection.invocationPath;
  const engineUnavailable = (reason: string) =>
    firmwareToolUnavailable(
      engine,
      operation,
      `${variable} is not a readable executable regular file: ${command}: ${reason}`,
    );
  const engineRefusal = await executableRegularFileRefusal(
    command,
    command,
    constants.R_OK | constants.X_OK,
  );
  if (engineRefusal !== undefined) throw engineUnavailable(engineRefusal);
  let sha256: string;
  try {
    sha256 = await files.hash(selection.resolvedPath, signal);
  } catch (cause: unknown) {
    if (cause instanceof ArtifactReaderFailure) throw cause;
    throw engineUnavailable(errorMessage(cause));
  }
  return {
    command: selection,
    sha256,
    fileSizeCeiling: await files.fileSizeCeiling(signal),
  };
};

interface FirmwareOutputBudget {
  readonly bytes: number;
  readonly entries: number;
}

export const firmwareFileSizeLimit = (
  fileSizeCeiling: number,
  budget?: FirmwareOutputBudget,
): number =>
  Math.min(
    fileSizeCeiling,
    Math.max(
      budget?.bytes ?? 0,
      budget === undefined
        ? FIRMWARE_LIMITS.reportBytes
        : extractionReportBytes(budget.entries),
      FIRMWARE_LIMITS.diagnosticBytes,
    ) + 1,
  );

const firmwareFileSizeControl = (
  fileSizeCeiling: number,
  budget?: FirmwareOutputBudget,
): FirmwareFileSizeControl | undefined => {
  if (budget === undefined) return undefined;
  const limit = firmwareFileSizeLimit(fileSizeCeiling, budget);
  const raises = (larger: FirmwareOutputBudget) =>
    firmwareFileSizeLimit(fileSizeCeiling, larger) > limit;
  if (raises({ ...budget, bytes: budget.bytes + 1 })) return "max_output_bytes";
  return raises({ ...budget, entries: budget.entries + 1 })
    ? "max_output_files"
    : undefined;
};

export const runFirmwareCommand = async (context: {
  engine: string;
  operation: string;
  command: string;
  limiter: string;
  fileSizeCeiling: number;
  args: readonly string[];
  cwd: string;
  environment: Readonly<Record<string, string | undefined>>;
  signal: AbortSignal;
  deadline: FirmwareDeadline;
  launcher?: FirmwareLauncher;
  resources: ArtifactResourceScope;
  outputBudget?: { root: string; bytes: number; entries: number };
  acceptReportedExtractionFailure?: boolean;
  limiterProbe?: true;
  retainCleanup(supervisor: ProviderProcessSupervisor): void;
}) => {
  const { engine, operation, signal } = context;
  const dialect = firmwareFailureDialect({
    engine,
    operation,
    phase: { signal, deadline: context.deadline },
  });
  const fileSizeBytes = firmwareFileSizeLimit(
    context.fileSizeCeiling,
    context.outputBudget,
  );
  const fileSizeControl = firmwareFileSizeControl(
    context.fileSizeCeiling,
    context.outputBudget,
  );
  const checkInterruption = () => {
    const failure = firmwarePhaseInterruption(
      operation,
      signal,
      context.deadline,
    );
    if (failure !== undefined) throw failure;
  };
  checkInterruption();
  const runId = `rea-firmware-${randomUUID()}`;
  const spawned = await (context.launcher ?? spawnOwnedProviderProcess)({
    command: context.limiterProbe === true ? context.command : context.limiter,
    arguments:
      context.limiterProbe === true
        ? [...context.args]
        : [
            ...prlimitArgumentVector(
              {
                address_space_bytes: FIRMWARE_LIMITS.addressSpaceBytes,
                file_bytes: fileSizeBytes,
                cpu_seconds: FIRMWARE_LIMITS.cpuSeconds,
              },
              context.command,
            ),
            ...context.args,
          ],
    expectedCommand: null,
    runId,
    cwd: context.cwd,
    hostEnvironment: context.environment,
    signal,
    env: {
      TMPDIR: context.cwd,
      OMP_NUM_THREADS: "1",
      OPENBLAS_NUM_THREADS: "1",
      RAYON_NUM_THREADS: "1",
      NO_COLOR: "1",
      ...(context.limiterProbe === true ? { LC_ALL: "C", LANG: "C" } : {}),
    },
  }).catch((cause: unknown) => {
    const cancellation = processInspectionCancellationError(cause, operation);
    const interruption =
      cancellation === undefined
        ? undefined
        : firmwarePhaseInterruption(operation, signal, context.deadline);
    const primary =
      cancellation === undefined
        ? classifyProviderFailure(cause, dialect)
        : interruption instanceof AnalysisTimeoutError
          ? interruption
          : cancellation;
    throw retainProcessInspectionCleanup(
      cause,
      primary,
      context.resources,
      operation,
    );
  });
  let failure: AnalysisError | undefined;
  const isFailedExit = (code: number | null | undefined) =>
    code !== undefined &&
    code !== 0 &&
    !(context.acceptReportedExtractionFailure === true && code === 1);
  const completedFailure = (snapshot: ProviderProcessSnapshot) => {
    if (isFailedExit(snapshot.exitCode)) {
      const capturedOutput = capturedProviderOutput(snapshot);
      const signalLimit = firmwareSignalLimitError(
        operation,
        snapshot.signal,
        fileSizeBytes,
        fileSizeControl,
        capturedOutput,
      );
      if (signalLimit !== undefined) return signalLimit;
      return new ProviderAdapterError(engine, operation, {
        capturedOutput,
        diagnostics: {
          reason:
            "Tool failed; inspect exit status and stderr for format, dependency, sandbox or resource-limit failures",
          ...capturedOutput,
        },
        remediationAction: `Inspect exit status and stderr for format, dependency, sandbox, or resource-limit failures. ${firmwareProcessLimitRecovery(fileSizeBytes, fileSizeControl)} A format or dependency failure is not repaired by changing analysis_timeout_ms.`,
      });
    }
    return undefined;
  };
  let completedFailureObserved = false;
  let diagnosticTruncated = false;
  const diagnosticController = new AbortController();
  const waitSignal = AbortSignal.any([signal, diagnosticController.signal]);
  const supervisor = new ProviderProcessSupervisor(
    {
      ...spawned,
      ownsProcessLifetime: true,
      cleanup:
        spawned.cleanup ?? (() => cleanupOwnedProcessGroup(spawned.ownership)),
    },
    {
      maxDiagnosticBytes: FIRMWARE_LIMITS.diagnosticBytes,
      onDiagnostic: (event) => {
        if (event.type === "output" && event.truncated === true) {
          diagnosticTruncated = true;
          if (!isAborted(diagnosticController.signal))
            diagnosticController.abort(
              new DOMException(
                "Firmware diagnostic capture budget exceeded",
                "AbortError",
              ),
            );
        }
        if (
          event.type === "exit" &&
          failure === undefined &&
          !diagnosticTruncated &&
          firmwarePhaseInterruption(operation, signal, context.deadline) ===
            undefined
        )
          completedFailureObserved = isFailedExit(event.code);
      },
    },
  );
  const checkDiagnostics = () => {
    if (diagnosticTruncated) {
      const snapshot = supervisor.snapshot();
      throw new AnalysisOutputError(
        operation,
        `Tool diagnostics exceeded the ${FIRMWARE_LIMITS.diagnosticBytes}-byte capture budget`,
        {
          capturedOutput: capturedProviderOutput(snapshot),
          userMessage: `Firmware diagnostics exceeded the ${String(FIRMWARE_LIMITS.diagnosticBytes)}-byte capture allowance. This release has no runtime override.`,
          remediationAction: firmwareLimitRecovery(
            `The firmware diagnostic capture allowance is ${String(FIRMWARE_LIMITS.diagnosticBytes)} bytes`,
          ),
        },
      );
    }
  };
  try {
    let pollMs = MIN_STAGING_POLL_MS;
    let previousObserved: FirmwareStagingUsage | undefined;
    while (!(await supervisor.waitForOutputClose(pollMs, waitSignal))) {
      checkDiagnostics();
      checkInterruption();
      if (context.outputBudget === undefined) {
        pollMs = Math.min(MAX_STAGING_POLL_MS, pollMs * 2);
        continue;
      }
      const checkStartedAt = performance.now();
      const observed = await checkFirmwareStagingBudget({
        root: context.outputBudget.root,
        maxBytes: context.outputBudget.bytes,
        maxEntries: context.outputBudget.entries,
        fileSizeBytes,
        operation,
        signal,
        deadline: context.deadline,
      });
      const checkElapsedMs = Math.max(0, performance.now() - checkStartedAt);
      pollMs = nextStagingPollDelayMs(
        pollMs,
        checkElapsedMs,
        observed,
        previousObserved,
        context.outputBudget,
      );
      previousObserved = observed;
    }
    checkDiagnostics();
    checkInterruption();
  } catch (cause: unknown) {
    failure ??= classifyProviderFailure(cause, dialect);
  }
  const stopped = await supervisor.stop();
  failure ??= firmwarePhaseInterruption(operation, signal, context.deadline);
  const snapshot = supervisor.snapshot();
  if (completedFailureObserved) failure = completedFailure(snapshot);
  if (stopped.status === "incomplete") {
    context.retainCleanup(supervisor);
    const previous =
      failure === undefined
        ? undefined
        : projectAnalysisErrorWithoutCapturedOutput(failure);
    throw new ProviderCleanupError(
      engine,
      [runId, context.cwd],
      {
        reason: stopped.reason,
        leader_pid: spawned.ownership.leaderPid,
        process_group_id: spawned.ownership.processGroupId,
        previous_error: previous ?? null,
      },
      {
        operation,
        cleanupPrimary: failure,
        capturedOutput: capturedProviderOutput(snapshot),
      },
    );
  }
  if (failure !== undefined) throw failure;
  return {
    stdout: snapshot.stdout,
    stderr: snapshot.stderr,
    exit_code: snapshot.exitCode,
    signal: snapshot.signal ?? null,
    command: context.command,
    args: [...context.args],
    resource_limiter: context.limiter,
  };
};

export const firmwareExecutionOutput = (
  execution: Pick<
    Awaited<ReturnType<typeof runFirmwareCommand>>,
    "stdout" | "stderr" | "exit_code" | "signal"
  >,
) =>
  capturedProviderOutput({
    stdout: execution.stdout,
    stderr: execution.stderr,
    exitCode: execution.exit_code,
    signal: execution.signal,
  });

export const readFirmwareCommandReport = async (context: {
  path: string;
  engine: string;
  operation: string;
  execution: Awaited<ReturnType<typeof runFirmwareCommand>>;
  files: FirmwareFileAccess;
  maxOutputFiles?: number;
  signal?: AbortSignal;
  deadline?: FirmwareDeadline;
}): Promise<unknown> => {
  const { maxOutputFiles } = context;
  const reportBytes =
    maxOutputFiles === undefined
      ? FIRMWARE_LIMITS.reportBytes
      : extractionReportBytes(maxOutputFiles);
  try {
    return await context.files.report(
      context.path,
      context.operation,
      context.signal,
      reportBytes,
    );
  } catch (cause: unknown) {
    if (cause instanceof ArtifactReaderFailure) {
      const { engine, operation, execution, deadline } = context;
      const signal = context.signal ?? deadline?.signal;
      const failure = classifyProviderFailure(
        cause,
        firmwareFailureDialect({
          engine,
          operation,
          phase:
            deadline === undefined || signal === undefined
              ? undefined
              : { signal, deadline },
        }),
      );
      if (cause.partialObservation !== undefined)
        failure.retainPartialObservation(cause.partialObservation);
      throw failure.retainCapturedOutput(firmwareExecutionOutput(execution));
    }
    const { engine, operation, execution } = context;
    const reportFailure =
      cause instanceof AnalysisOutputError
        ? cause.reason
        : `Report could not be read: ${errorMessage(cause)}`;
    const diagnostics = {
      ...(cause instanceof AnalysisOutputError ? cause.diagnostics : {}),
      report_path: context.path,
      report_failure: reportFailure,
      command: execution.command,
      args: execution.args,
      resource_limiter: execution.resource_limiter,
      ...firmwareExecutionOutput(execution),
    };
    const oversized =
      cause instanceof AnalysisOutputError &&
      cause.diagnostics?.report_state === "oversized";
    if (execution.exit_code === 1 && !oversized)
      throw new ProviderAdapterError(engine, operation, {
        cause,
        diagnostics: {
          reason:
            "Tool exited 1 without a usable analysis report; inspect stderr for startup, sandbox or dependency failures",
          ...diagnostics,
        },
      });
    const reportFacts =
      "Review diagnostics.report_state, the exit status and captured stdout/stderr. REA did not retry or substitute an empty result. diagnostics.command and diagnostics.args record what ran; their workspace paths are REA-private and removed after the attempt, so they cannot be replayed as-is.";
    const reportAllowance =
      maxOutputFiles === undefined
        ? firmwareLimitRecovery(
            `The firmware report allowance is ${String(reportBytes)} bytes`,
          )
        : `The report allowance is ${String(reportBytes)} bytes for max_output_files ${String(maxOutputFiles)}. Increase max_output_files when it is below its schema maximum, or choose a smaller input or max_depth. Repeating the unchanged request fails the same way.`;
    const observed =
      execution.exit_code === 0
        ? `${engine} exited successfully but left no usable report (${reportFailure}), so ${operation} produced no Evidence. A successful exit status is not an empty or complete result.`
        : `${engine} left no usable report (${reportFailure}), so ${operation} produced no Evidence.`;
    throw new AnalysisOutputError(
      operation,
      `${engine} exited ${String(execution.exit_code)} without a usable report: ${reportFailure}`,
      {
        cause,
        diagnostics,
        userMessage: oversized ? `${observed} ${reportAllowance}` : observed,
        remediationAction: oversized
          ? `${reportFacts} ${reportAllowance} \`rea doctor\` checks configuration only and cannot recover this report.`
          : `${reportFacts} Rerun the same REA request to check whether this is intermittent; each attempt uses a fresh workspace. If it recurs, copy the selected input bytes into a new directory and run diagnostics.command with the same flags, replacing every private path with your copy and a new report path, under the documented firmware resource limits; confirm that it writes the requested report. \`rea doctor\` checks configuration only and cannot recover this report.`,
      },
    );
  }
};
