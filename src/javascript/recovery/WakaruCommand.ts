import { capturedProviderOutput } from "../../process/capturedProviderOutput.js";
import { selectArtifactCommandPath } from "../../process/ArtifactCommandPath.js";
import type { HostPlatform } from "../../platform/HostPlatform.js";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  AnalysisArtifactChangedError,
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import {
  ArtifactReaderFailure,
  type ArtifactResourceScope,
} from "../../resources/index.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { analysisErrorWithCancellation } from "../../domain/analysisErrorCancellation.js";
import { prlimitArgumentVector } from "../../process/LinuxResourceLimits.js";
import {
  processInspectionCancellationError,
  retainProcessInspectionCleanup,
} from "../../providers/OwnedCommandCleanup.js";
import { cleanupOwnedProcessGroup } from "../../process/ProcessOwnership.js";
import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
  type OwnedProviderProcessSpawnOptions,
  type SpawnedOwnedProviderProcess,
} from "../../process/ProviderProcess.js";
import {
  checkRecoveryDeadline,
  inventoryRecoveryFiles,
  fingerprintRecoveryFile,
} from "./RecoveryFiles.js";
import { RECOVERY_LIMITS, wakaruFixedLimitRecovery } from "./WakaruRelease.js";
import { errorMessage } from "../../kernel/errorMessage.js";

const OPERATION = "recover_javascript_sources";
const WAKARU_REQUIREMENT =
  "Provide an absolute REA_WAKARU_COMMAND pointing to a Wakaru ^1.13.0 binary (verified with 1.14.0); no tool is installed by REA. See docs/guides/javascript/javascript-recovery.md#install-wakaru.";

/**
 * The capability gate is the caller-supplied binary, not the host platform:
 * Wakaru ships native binaries for Linux and macOS, and the version probe at
 * execution time admits only ^1.13.0.
 */
export const wakaruCommandConfigured = (
  environment: Readonly<Record<string, string | undefined>>,
): boolean => isAbsolute(environment.REA_WAKARU_COMMAND ?? "");

/** Inject the owned process launcher while retaining production protocol parsing. */
export type WakaruLauncher = (
  options: OwnedProviderProcessSpawnOptions,
) => Promise<SpawnedOwnedProviderProcess>;

/** Cleanup failure carrying the live supervisor so the provider can retry it. */
export class WakaruCleanupFailure extends ProviderCleanupError {
  constructor(
    readonly cleanupOwner: ProviderProcessSupervisor,
    readonly runId: string,
    readonly cwd: string,
    reason: string,
    previousError: unknown,
    snapshot: ReturnType<ProviderProcessSupervisor["snapshot"]>,
  ) {
    super(
      "wakaru",
      [runId, cwd],
      {
        reason,
        previous_error:
          previousError instanceof Error ? previousError.message : null,
        exit_code: snapshot.exitCode ?? null,
        signal: snapshot.signal ?? null,
      },
      {
        operation: OPERATION,
        cause: previousError,
        ...(previousError instanceof AnalysisError
          ? { cleanupPrimary: previousError }
          : {}),
        capturedOutput: capturedProviderOutput(snapshot),
      },
    );
  }
}

/** Resolve and fingerprint explicitly configured tools; acquire nothing at startup. */
export const resolveWakaruCommand = async (
  environment: Readonly<Record<string, string | undefined>>,
  /** The host Wakaru runs on; the prlimit ceilings are required on Linux only. */
  host: HostPlatform,
  resources?: ArtifactResourceScope,
  signal?: AbortSignal,
) => {
  // No setting makes another host supported, so the host is refused before
  // the configuration is read.
  if (!wakaruHostSupported(host.platform, host.architecture)) {
    const reason = `Wakaru recovery runs only on Linux x64; this host is ${host.platform} ${host.architecture}`;
    throw new AnalysisCapabilityUnavailableError("wakaru", OPERATION, reason, {
      userMessage: `${reason}.`,
      remediationAction: `Run ${OPERATION} on a Linux x64 host with REA_WAKARU_COMMAND set; no setting enables it on this host.`,
    });
  }
  const configured = environment.REA_WAKARU_COMMAND;
  if (configured === undefined || !isAbsolute(configured))
    throw new AnalysisCapabilityUnavailableError(
      "wakaru",
      OPERATION,
      WAKARU_REQUIREMENT,
      { userMessage: WAKARU_REQUIREMENT },
    );
  try {
    const selection = await selectArtifactCommandPath(configured, signal);
    await access(selection.resolvedPath, constants.R_OK | constants.X_OK);
    const fingerprint = await fingerprintRecoveryFile(
      selection.resolvedPath,
      RECOVERY_LIMITS.outputBytes,
      signal,
      resources,
    );
    const limiter = await resolveWakaruLimiter(environment, host, signal);
    return { command: selection, limiter, ...fingerprint };
  } catch (cause: unknown) {
    if (
      cause instanceof AnalysisCancelledError ||
      cause instanceof AnalysisArtifactChangedError ||
      (cause instanceof ArtifactReaderFailure &&
        (cause.cleanup !== undefined || cause.reason === "cancelled"))
    )
      throw cause;
    const reason = `Configured Wakaru or util-linux prlimit is unavailable: ${errorMessage(cause)}`;
    throw new AnalysisCapabilityUnavailableError("wakaru", OPERATION, reason, {
      cause,
      userMessage: reason,
    });
  }
};

/**
 * util-linux prlimit bounds the Wakaru worker on Linux. Elsewhere it is
 * optional: a missing limiter runs the worker directly, and the result
 * records that the prlimit ceilings did not apply.
 */
const resolveWakaruLimiter = async (
  environment: Readonly<Record<string, string | undefined>>,
  host: HostPlatform,
  signal?: AbortSignal,
) => {
  const limiter =
    environment.REA_JAVASCRIPT_PRLIMIT_COMMAND ?? "/usr/bin/prlimit";
  try {
    if (!isAbsolute(limiter))
      throw new TypeError("REA_JAVASCRIPT_PRLIMIT_COMMAND must be absolute");
    const limiterSelection = await selectArtifactCommandPath(limiter, signal);
    await access(limiterSelection.resolvedPath, constants.X_OK);
    if (!(await stat(limiter)).isFile())
      throw new TypeError(`Resource limiter is not a regular file: ${limiter}`);
    return limiterSelection;
  } catch (cause: unknown) {
    if (host.platform === "linux") throw cause;
    return null;
  }
};

type WakaruCommandContext = {
  command: string;
  /** Null on a non-Linux host without prlimit: the worker runs unenforced. */
  limiter: string | null;
  arguments: readonly string[];
  cwd: string;
  deadline: number;
  environment: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  launcher?: WakaruLauncher;
  staging?: string;
  resources: ArtifactResourceScope;
};

/** Run one bounded command and verify cleanup before consuming its output. */
export const runWakaruCommand = async (context: WakaruCommandContext) => {
  checkRecoveryDeadline(context.deadline, context.signal);
  const runId = `rea-wakaru-${randomUUID()}`;
  const spawned = await (context.launcher ?? spawnOwnedProviderProcess)({
    command: context.limiter ?? context.command,
    arguments:
      context.limiter === null
        ? [...context.arguments]
        : [
            ...prlimitArgumentVector(
              {
                address_space_bytes: RECOVERY_LIMITS.addressSpaceBytes,
                file_bytes: RECOVERY_LIMITS.outputBytes,
                cpu_seconds: RECOVERY_LIMITS.cpuSeconds,
              },
              context.command,
            ),
            ...context.arguments,
          ],
    expectedCommand: null,
    runId,
    cwd: context.cwd,
    hostEnvironment: context.environment,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    env: { TMPDIR: context.cwd, RAYON_NUM_THREADS: "1", NO_COLOR: "1" },
  }).catch((cause: unknown) => {
    const cancellation = processInspectionCancellationError(cause, OPERATION);
    let primary: AnalysisError;
    if (cancellation !== undefined) {
      primary = cancellation;
    } else {
      const physical = new ProviderAdapterError("wakaru", OPERATION, {
        cause,
        diagnostics: {
          reason:
            context.limiter === null
              ? "Failed to launch configured Wakaru"
              : "Failed to launch configured Wakaru through util-linux prlimit",
          command: context.command,
          detail: errorMessage(cause),
        },
      });
      primary =
        context.signal?.aborted === true
          ? analysisErrorWithCancellation(
              physical,
              cancelledBy(OPERATION, context.signal),
            )
          : physical;
    }
    throw retainProcessInspectionCleanup(
      cause,
      primary,
      context.resources,
      OPERATION,
    );
  });
  let oversized = false;
  const supervisor = new ProviderProcessSupervisor(
    {
      ...spawned,
      ownsProcessLifetime: true,
      cleanup:
        spawned.cleanup ?? (() => cleanupOwnedProcessGroup(spawned.ownership)),
    },
    {
      maxDiagnosticBytes: {
        stdout: RECOVERY_LIMITS.reportBytes,
        stderr: RECOVERY_LIMITS.reportBytes,
      },
      onDiagnostic: (event) => {
        if (
          event.type === "output" &&
          event.totalBytes > RECOVERY_LIMITS.reportBytes
        )
          oversized = true;
      },
    },
  );
  let failure: unknown;
  try {
    while (!(await supervisor.waitForOutputClose(100))) {
      checkRecoveryDeadline(context.deadline, context.signal);
      if (oversized)
        throw new AnalysisOutputError(
          OPERATION,
          "Wakaru diagnostic stream exceeds 8 MiB",
          wakaruFixedLimitRecovery(
            `Wakaru diagnostic stream exceeds the ${String(RECOVERY_LIMITS.reportBytes)}-byte report allowance`,
          ),
        );
      if (context.staging !== undefined)
        await inventoryRecoveryFiles(
          context.staging,
          context.signal,
          context.resources,
        );
    }
    checkRecoveryDeadline(context.deadline, context.signal);
    if (oversized)
      throw new AnalysisOutputError(
        OPERATION,
        "Wakaru diagnostic stream exceeds 8 MiB",
        wakaruFixedLimitRecovery(
          `Wakaru diagnostic stream exceeds the ${String(RECOVERY_LIMITS.reportBytes)}-byte report allowance`,
        ),
      );
  } catch (cause: unknown) {
    failure = cause;
  }
  const stopped = await supervisor.stop();
  const snapshot = supervisor.snapshot();
  if (context.signal?.aborted === true) {
    const cancelled = cancelledBy(OPERATION, context.signal);
    if (failure === undefined || failure instanceof AnalysisError)
      failure = analysisErrorWithCancellation(failure, cancelled);
  }
  const captured = capturedProviderOutput(snapshot);
  if (failure instanceof AnalysisError) failure.retainCapturedOutput(captured);
  if (stopped.status === "incomplete")
    throw new WakaruCleanupFailure(
      supervisor,
      runId,
      context.cwd,
      stopped.reason,
      failure,
      snapshot,
    );
  if (failure !== undefined) throw failure;
  return {
    exit_code: captured.exit_code ?? null,
    signal: captured.signal ?? null,
    stdout: captured.stdout,
    stderr: captured.stderr,
    command: context.command,
    arguments: [...context.arguments],
    resource_limiter: context.limiter,
  };
};
