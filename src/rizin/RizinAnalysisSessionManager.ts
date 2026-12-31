import { copyFile, mkdtemp, rm, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupOwnedProcessGroup } from "../process/ProcessOwnership.js";
import type {
  AnalysisCleanupReleaseClaim,
  AnalysisError,
} from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisOutputError,
  AnalysisTimeoutError,
  OwnerCancellation,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import type { AnalysisCapturedOutput } from "../domain/analysisErrorBase.js";
import { createEvidence, type Evidence } from "../domain/evidence.js";
import { err, ok, type Result } from "../domain/result.js";
import { analysisErrorWithCleanupFailure } from "../domain/analysisErrorCleanup.js";
import { unknownTarget } from "../domain/targetIdentity.js";
import { utf8HeadExcerpt } from "../domain/utf8HeadExcerpt.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { FifoQueue } from "../kernel/FifoQueue.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { waitForCommandTurn } from "../process/AbortablePromise.js";
import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
  type SpawnedOwnedProviderProcess,
} from "../process/ProviderProcess.js";
import type {
  BoundedProviderExecutableLookup,
  ProviderExecutableLookupFailure,
} from "../process/ProviderExecutable.js";
import {
  bufferedRizinFrame,
  CLEANUP_COMMAND_TIMEOUT_MS,
  decodeRizinFrameBytes,
  hasUnclaimedRizinFrames,
  RizinProcessExitError,
  waitForCommandFrames,
  waitForFrame,
  type RizinFrame,
  type RizinFrameSessionState,
} from "./RizinDebugFrames.js";
import {
  MAX_FRAME_BYTES,
  MAX_QUEUED_FRAME_BYTES,
  MAX_QUEUED_FRAMES,
  type RizinCommandCapture,
  type RizinCommandInterruption,
} from "./RizinDebugEvidence.js";
import { RIZIN_ANALYSIS_PROVIDER_IDENTITY } from "./RizinAnalysisProviderMetadata.js";
import {
  rizinExecutableResolver,
  rizinLookupFailure,
} from "./RizinExecutable.js";

const MAX_SESSIONS = 8;
const MAX_PENDING_COMMANDS = 16;
const SESSION_DEADLINE_MS = 8 * 60_000;
const MAX_RECENT_STDERR_BYTES = 4096;
const MAX_HISTORY_FRAMES = 64;
const MAX_RECENT_FRAME_BYTES = 16 * 1024;
const MIN_QUEUED_FRAME_CHARGE_BYTES = 64;
const MAX_DIAGNOSTIC_BYTES = 64 * 1024;
const MAX_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_COMMAND_STDERR_BYTES = 64 * 1024;

const trimBufferedStderr = (parts: Buffer[], limit: number): boolean => {
  let total = parts.reduce((sum, part) => sum + part.length, 0);
  if (total <= limit) return false;
  let excess = total - limit;
  while (excess > 0 && parts.length > 0) {
    const first = parts[0]!;
    if (first.length <= excess) {
      parts.shift();
      excess -= first.length;
    } else {
      parts[0] = first.subarray(excess);
      excess = 0;
    }
  }
  return true;
};
const sha256File = async (
  path: string,
  signal?: AbortSignal,
): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(
    path,
    signal === undefined ? undefined : { signal },
  ))
    hash.update(chunk as Buffer);
  return hash.digest("hex");
};

const snapshotCleanupObservation = (
  directory: string,
): { readonly reason: string; readonly resources: readonly string[] } => ({
  reason: `The temporary artifact snapshot ${directory} could not be removed.`,
  resources: [directory],
});

const snapshotLaunchInput = async (
  path: string,
  expectedSha256: string | undefined,
  onCleanupFailure?: (directory: string) => void,
  signal?: AbortSignal,
): Promise<
  Result<
    { readonly launchPath: string; readonly snapshotDirectory?: string },
    AnalysisError
  >
> => {
  if (expectedSha256 === undefined) return ok({ launchPath: path });
  let snapshotDirectory: string | undefined;
  try {
    const directory = await mkdtemp(join(tmpdir(), "rea-rizin-analysis-"));
    snapshotDirectory = directory;
    const launchPath = join(directory, "artifact");
    await copyFile(path, launchPath);
    if ((await sha256File(launchPath, signal)) !== expectedSha256) {
      const cleaned = await removeSnapshotDirectory(directory);
      if (!cleaned) onCleanupFailure?.(directory);
      return err(
        new AnalysisInputError("start_rizin_session", {
          userMessage: `The selected artifact changed before the rizin session opened: ${path}`,
          ...(cleaned
            ? {}
            : { cleanup: snapshotCleanupObservation(directory) }),
        }),
      );
    }
    return ok({ launchPath, snapshotDirectory });
  } catch (cause) {
    if (signal?.aborted) {
      const directory = snapshotDirectory;
      const cleaned = await removeSnapshotDirectory(directory);
      if (!cleaned && directory !== undefined) onCleanupFailure?.(directory);
      return err(
        cancelledBy("start_rizin_session", signal, {
          ...(directory !== undefined && !cleaned
            ? { cleanup: snapshotCleanupObservation(directory) }
            : {}),
        }),
      );
    }
    const directory = snapshotDirectory;
    const cleanupFailed =
      directory !== undefined && !(await removeSnapshotDirectory(directory));
    if (cleanupFailed && directory !== undefined) onCleanupFailure?.(directory);
    return err(
      new AnalysisInputError("start_rizin_session", {
        cause,
        userMessage: `Cannot prepare the selected artifact for the rizin session: ${path}`,
        ...(cleanupFailed
          ? { cleanup: snapshotCleanupObservation(directory!) }
          : {}),
      }),
    );
  }
};

const removeSnapshotDirectory = async (
  snapshotDirectory: string | undefined,
): Promise<boolean> => {
  if (snapshotDirectory === undefined) return true;
  try {
    await rm(snapshotDirectory, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
};

const COMMAND_OUTPUT_LIMIT = {
  setting: "rizin analysis command output",
  value: MAX_COMMAND_OUTPUT_BYTES,
  source: "default" as const,
  defaultValue: MAX_COMMAND_OUTPUT_BYTES,
  minimum: MAX_COMMAND_OUTPUT_BYTES,
  maximum: MAX_COMMAND_OUTPUT_BYTES,
  unit: "bytes" as const,
};

interface RizinAnalysisSession extends RizinFrameSessionState {
  readonly id: string;
  readonly callerSelectedPath: string;
  readonly path: string;
  readonly digestVerified: boolean;
  readonly launchPath: string;
  readonly snapshotDirectory?: string;
  readonly launched: SpawnedOwnedProviderProcess;
  readonly history: string[];
  readonly recentStderr: Buffer[];
  commandStderr: Buffer[];
  commandStderrBytes: number;
  commandStderrFailure: boolean;
  commandStderrTruncated: boolean;
  recentStderrTruncated: boolean;
  historyTruncated: boolean;
  commandTail: Promise<void>;
  pendingCommandCount: number;
  ready: boolean;
  closing: boolean;
  readonly cleanupReleaseClaims: Set<RizinCleanupClaim>;
}

interface RizinCleanupClaim extends AnalysisCleanupReleaseClaim {
  release(): void;
}

const cleanupClaim = (): RizinCleanupClaim => {
  let released = false;
  return {
    get cleanupReleased(): boolean {
      return released;
    },
    release(): void {
      released = true;
    },
  };
};

const commandCapturedOutput = (
  capture: RizinCommandCapture,
): AnalysisCapturedOutput => ({
  stdout: capture.output,
  stderr: "",
  truncated: capture.outputTruncated,
  ...(capture.outputInvalidUtf8 ? { stdout_invalid_utf8: true as const } : {}),
});

const sessionProtocolReason = (
  session: RizinAnalysisSession,
): string | undefined => session.protocolError?.reason;

interface RizinAnalysisSessionManagerOptions {
  readonly startupTimeoutMs?: number;
  readonly frameTimeoutMs?: number;
  readonly spawnProcess?: typeof spawnOwnedProviderProcess;
  readonly platform?: NodeJS.Platform;
  readonly resolveExecutableBounded?: BoundedProviderExecutableLookup;
  readonly versionCheck?: (
    executable: string,
    signal?: AbortSignal,
  ) => Promise<Result<null, AnalysisError>>;
}

export interface RizinCommandResult {
  readonly command: string;
  readonly output: string;
  readonly output_truncated: boolean;
  readonly output_invalid_utf8?: true;
  readonly completion_status: "complete" | "unknown";
  readonly command_error: boolean;
  readonly command_code: number | null;
  readonly command_logs: ReadonlyArray<{
    readonly type: string;
    readonly origin?: string;
    readonly message: string;
  }>;
  readonly command_stderr_truncated?: true;
}

export interface RizinCommandExecution {
  readonly result: RizinCommandResult;
  readonly evidence: Evidence;
}

export interface RizinAnalysisSessionStatus {
  readonly session_id: string;
  readonly state: "ready" | "closed";
  readonly caller_selected_path: string;
  readonly resolved_path: string;
  readonly recent_output: readonly string[];
  readonly recent_stderr: string;
  readonly output_invalid_utf8: boolean;
  readonly protocol_error: string | null;
}

const commandFailed = (output: string): boolean =>
  /(^|\n)ERROR:/u.test(output) || /(^|\n)WARNING: Cannot/u.test(output);

export class RizinAnalysisSessionManager {
  readonly #sessions = new Map<string, RizinAnalysisSession>();
  readonly #environment: Readonly<NodeJS.ProcessEnv>;
  readonly #commandName: string;
  readonly #resolveExecutableBounded: BoundedProviderExecutableLookup;
  readonly #spawnProcess: typeof spawnOwnedProviderProcess;
  readonly #platform: NodeJS.Platform;
  readonly #startupTimeoutMs: number;
  readonly #frameTimeoutMs: number;
  readonly #versionCheck:
    | ((
        executable: string,
        signal?: AbortSignal,
      ) => Promise<Result<null, AnalysisError>>)
    | undefined;
  readonly #retainedCleanup = new Set<RizinAnalysisSession>();
  readonly #retainedSnapshotDirectories = new Set<string>();
  readonly #capacityReservations = new Set<symbol>();
  readonly #starts = new Set<
    Promise<Result<{ readonly session_id: string }, AnalysisError>>
  >();
  readonly #startControllers = new Set<AbortController>();
  #command: Result<string, ProviderExecutableLookupFailure>;
  #closingAll = false;

  constructor(
    environment: Readonly<NodeJS.ProcessEnv> = process.env,
    options: RizinAnalysisSessionManagerOptions = {},
  ) {
    this.#environment = { ...environment };
    this.#commandName = environment.REA_RIZIN_COMMAND ?? "rizin";
    this.#spawnProcess = options.spawnProcess ?? spawnOwnedProviderProcess;
    this.#platform = options.platform ?? HOST_PLATFORM.platform;
    this.#resolveExecutableBounded =
      options.resolveExecutableBounded ??
      rizinExecutableResolver(this.#platform);
    this.#startupTimeoutMs = options.startupTimeoutMs ?? SESSION_DEADLINE_MS;
    this.#frameTimeoutMs = options.frameTimeoutMs ?? SESSION_DEADLINE_MS;
    this.#versionCheck = options.versionCheck;
    this.#command = ok(this.#commandName);
  }

  get executable(): Result<string, ProviderExecutableLookupFailure> {
    return this.#command;
  }

  async start(
    input: {
      readonly path: string;
      readonly expectedSha256?: string;
      readonly launchArguments?: readonly string[];
    },
    signal?: AbortSignal,
  ): Promise<Result<{ readonly session_id: string }, AnalysisError>> {
    if (this.#closingAll)
      return err(
        new AnalysisInputError("start_rizin_session", {
          userMessage: "The rizin session manager is closing.",
        }),
      );
    if (this.#sessions.size + this.#capacityReservations.size >= MAX_SESSIONS)
      return err(
        new AnalysisInputError("start_rizin_session", {
          userMessage: `At most ${String(MAX_SESSIONS)} rizin sessions can be active.`,
        }),
      );
    const controller = new AbortController();
    const reservation = Symbol("rizin-analysis-start");
    this.#capacityReservations.add(reservation);
    this.#startControllers.add(controller);
    const effectiveSignal =
      signal === undefined
        ? controller.signal
        : AbortSignal.any([signal, controller.signal]);
    const startup = this.#startUncoordinated(
      input,
      reservation,
      effectiveSignal,
    );
    this.#starts.add(startup);
    try {
      return await startup;
    } finally {
      this.#starts.delete(startup);
      this.#startControllers.delete(controller);
      this.#capacityReservations.delete(reservation);
    }
  }

  async #startUncoordinated(
    input: {
      readonly path: string;
      readonly expectedSha256?: string;
      readonly launchArguments?: readonly string[];
    },
    reservation: symbol,
    signal?: AbortSignal,
  ): Promise<Result<{ readonly session_id: string }, AnalysisError>> {
    if (this.#closingAll)
      return err(
        new AnalysisInputError("start_rizin_session", {
          userMessage: "The rizin session manager is closing.",
        }),
      );
    if (this.#sessions.size >= MAX_SESSIONS)
      return err(
        new AnalysisInputError("start_rizin_session", {
          userMessage: `At most ${String(MAX_SESSIONS)} rizin sessions can be active.`,
        }),
      );
    if (signal?.aborted) return err(cancelledBy("start_rizin_session", signal));
    const callerPath = input.path;
    let path: string;
    try {
      path = absoluteCallerPath(callerPath);
    } catch (cause) {
      return err(
        new AnalysisInputError("start_rizin_session", {
          cause,
          userMessage: `The selected path is not a usable local path: ${String(callerPath)}`,
        }),
      );
    }
    try {
      const observed = await stat(path);
      if (!observed.isFile())
        return err(
          new AnalysisInputError("start_rizin_session", {
            userMessage: `The selected path is not a regular file: ${path}`,
          }),
        );
      if (input.expectedSha256 !== undefined) {
        const digest = await sha256File(path, signal);
        if (digest !== input.expectedSha256)
          return err(
            new AnalysisInputError("start_rizin_session", {
              userMessage: `The selected artifact changed before the rizin session opened: ${path}`,
            }),
          );
      }
    } catch (cause) {
      if (signal?.aborted)
        return err(cancelledBy("start_rizin_session", signal));
      return err(
        new AnalysisInputError("start_rizin_session", {
          cause,
          userMessage: `Cannot read the selected artifact: ${path}`,
        }),
      );
    }
    const resolved = await this.#resolveExecutableBounded(
      this.#commandName,
      this.#environment,
      signal,
    );
    if (signal?.aborted) return err(cancelledBy("start_rizin_session", signal));
    if (!resolved.ok) {
      this.#command = resolved;
      return err(
        rizinLookupFailure(
          "start_rizin_session",
          this.#commandName,
          resolved.error,
        ),
      );
    }
    this.#command = resolved;
    if (this.#versionCheck !== undefined) {
      const version = await this.#versionCheck(resolved.value, signal);
      if (!version.ok) return version;
    }
    if (signal?.aborted) return err(cancelledBy("start_rizin_session", signal));
    const prepared = await snapshotLaunchInput(
      path,
      input.expectedSha256,
      (directory) => this.#retainedSnapshotDirectories.add(directory),
      signal,
    );
    if (signal?.aborted) {
      if (!prepared.ok && prepared.error.cleanup !== undefined) return prepared;
      const cleaned = await removeSnapshotDirectory(
        prepared.ok ? prepared.value.snapshotDirectory : undefined,
      );
      if (
        !cleaned &&
        prepared.ok &&
        prepared.value.snapshotDirectory !== undefined
      )
        this.#retainedSnapshotDirectories.add(prepared.value.snapshotDirectory);
      return err(
        cancelledBy("start_rizin_session", signal, {
          ...(prepared.ok &&
          prepared.value.snapshotDirectory !== undefined &&
          !cleaned
            ? {
                cleanup: snapshotCleanupObservation(
                  prepared.value.snapshotDirectory,
                ),
              }
            : {}),
        }),
      );
    }
    if (!prepared.ok) return prepared;
    let launched: SpawnedOwnedProviderProcess;
    try {
      launched = await this.#spawnProcess({
        command: resolved.value,
        arguments: [
          "-N",
          "-0",
          "-e",
          "scr.color=0",
          ...(input.launchArguments ?? []),
          prepared.value.launchPath,
        ],
        runId: `rizin-analysis-${randomUUID()}`,
        hostEnvironment: { ...this.#environment },
        stdin: "pipe",
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (cause) {
      const cleaned = await removeSnapshotDirectory(
        prepared.value.snapshotDirectory,
      );
      if (!cleaned && prepared.value.snapshotDirectory !== undefined)
        this.#retainedSnapshotDirectories.add(prepared.value.snapshotDirectory);
      return err(
        new AnalysisInputError("start_rizin_session", {
          cause,
          userMessage: `Unable to start ${resolved.value} -N -0: ${cause instanceof Error ? cause.message : "unknown error"}`,
          ...(cleaned || prepared.value.snapshotDirectory === undefined
            ? {}
            : {
                cleanup: snapshotCleanupObservation(
                  prepared.value.snapshotDirectory,
                ),
              }),
        }),
      );
    }
    const supervisor = new ProviderProcessSupervisor(
      {
        ...launched,
        ownsProcessLifetime: true,
        cleanup:
          launched.cleanup ??
          (() => cleanupOwnedProcessGroup(launched.ownership)),
      },
      { captureStdout: false, maxDiagnosticBytes: MAX_DIAGNOSTIC_BYTES },
    );
    const session: RizinAnalysisSession = {
      id: randomUUID(),
      callerSelectedPath: callerPath,
      path,
      digestVerified: input.expectedSha256 !== undefined,
      launchPath: prepared.value.launchPath,
      ...(prepared.value.snapshotDirectory === undefined
        ? {}
        : { snapshotDirectory: prepared.value.snapshotDirectory }),
      launched,
      supervisor,
      frames: new FifoQueue(),
      frameWaiters: [],
      history: [],
      recentStderr: [],
      commandStderr: [],
      commandStderrBytes: 0,
      commandStderrFailure: false,
      commandStderrTruncated: false,
      recentStderrTruncated: false,
      historyTruncated: false,
      queuedFrameBytes: 0,
      frameChunks: [],
      bufferedFrameBytes: 0,
      invalidUtf8Observed: false,
      exited: false,
      protocolError: undefined,
      commandOutputDropped: false,
      discardingOversizedFrame: false,
      commandTail: Promise.resolve(),
      pendingCommandCount: 0,
      ready: false,
      closing: false,
      cleanupReleaseClaims: new Set(),
    };
    this.#sessions.set(session.id, session);
    this.#capacityReservations.delete(reservation);
    launched.process.stdout?.on("data", (chunk: Buffer | string) =>
      this.#receive(
        session,
        Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
      ),
    );
    launched.process.stdin?.on("error", (cause: Error) =>
      this.#failProtocol(
        session,
        `Rizin stdin stream failed: ${cause.message}`,
      ),
    );
    launched.process.stderr?.on("data", (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      session.recentStderr.push(bytes);
      session.commandStderr.push(bytes);
      session.commandStderrBytes += bytes.length;
      if (commandFailed(bytes.toString("utf8")))
        session.commandStderrFailure = true;
      session.recentStderrTruncated =
        trimBufferedStderr(session.recentStderr, MAX_RECENT_STDERR_BYTES) ||
        session.recentStderrTruncated;
      session.commandStderrTruncated =
        trimBufferedStderr(session.commandStderr, MAX_COMMAND_STDERR_BYTES) ||
        session.commandStderrTruncated;
      session.commandStderrBytes = session.commandStderr.reduce(
        (sum, part) => sum + part.length,
        0,
      );
    });
    launched.process.once("exit", () => {
      session.exited = true;
      for (const waiter of session.frameWaiters.splice(0))
        waiter.reject(new RizinProcessExitError());
    });
    try {
      await waitForFrame(
        session,
        this.#startupTimeoutMs,
        signal,
        "start_rizin_session",
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (signal?.aborted) throw cancelledBy("start_rizin_session", signal);
      if (session.exited)
        throw new RizinProcessExitError("Rizin exited during startup.");
      if (session.protocolError !== undefined)
        throw new Error(session.protocolError.reason);
    } catch (cause) {
      const closed = await this.#stop(session);
      if (!closed.ok) return err(closed.error);
      if (signal?.aborted)
        return err(cancelledBy("start_rizin_session", signal));
      return err(
        new AnalysisInputError("start_rizin_session", {
          cause,
          userMessage: `${resolved.value} did not produce an initial rizin frame.`,
        }),
      );
    }
    session.ready = true;
    return ok({ session_id: session.id });
  }

  async execute(
    sessionId: string,
    command: string,
    signal?: AbortSignal,
    options: {
      readonly commandTimeoutMs?: number;
      readonly operation?: string;
    } = {},
  ): Promise<Result<RizinCommandExecution, AnalysisError>> {
    const session = this.#sessions.get(sessionId);
    const operation = options.operation ?? "rizin_command";
    if (
      session === undefined ||
      !session.ready ||
      session.exited ||
      session.protocolError !== undefined ||
      session.closing ||
      this.#closingAll
    )
      return err(new AnalysisInputError(operation));
    if (command.length === 0 || /[\r\n\u0000]/u.test(command))
      return err(new AnalysisInputError(operation));
    if (session.pendingCommandCount >= MAX_PENDING_COMMANDS)
      return err(
        new AnalysisInputError(operation, {
          userMessage: "Rizin command queue capacity reached.",
        }),
      );
    session.pendingCommandCount += 1;
    let release!: () => void;
    const previous = session.commandTail;
    session.commandTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired = false;
    try {
      await waitForCommandTurn(previous, signal, operation);
      acquired = true;
      if (signal?.aborted) return err(cancelledBy(operation, signal));
      return await this.#executeNow(
        session,
        operation,
        command,
        options.commandTimeoutMs ?? this.#frameTimeoutMs,
        signal,
      );
    } catch (cause) {
      return err(cause as AnalysisError);
    } finally {
      if (acquired) {
        session.pendingCommandCount -= 1;
        release();
      } else
        void previous.then(() => {
          session.pendingCommandCount -= 1;
          release();
        });
    }
  }

  async #executeNow(
    session: RizinAnalysisSession,
    operation: string,
    command: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Result<RizinCommandExecution, AnalysisError>> {
    if (session.exited || session.protocolError !== undefined)
      return err(new AnalysisInputError(operation));
    if (signal?.aborted) return err(cancelledBy(operation, signal));
    session.commandStderr = [];
    session.commandStderrBytes = 0;
    session.commandStderrFailure = false;
    session.commandStderrTruncated = false;
    const marker = `__REA_ANALYSIS_COMMAND_COMPLETE_${randomUUID().replaceAll("-", "")}__`;
    const stdin = session.launched.process.stdin;
    if (stdin === null || stdin === undefined)
      return err(
        new AnalysisOutputError(
          operation,
          "The rizin session has no writable stdin.",
        ),
      );
    if (hasUnclaimedRizinFrames(session)) {
      const reason =
        "Unsolicited Rizin frames arrived before a command; command output can no longer be safely correlated.";
      session.protocolError = {
        code: "output-correlation-failure",
        reason,
      };
      session.ready = false;
      const stopped = await this.#stop(session);
      const failure = new AnalysisOutputError(operation, reason);
      return err(
        stopped.ok
          ? failure
          : this.#retainCleanupFailure(
              session,
              analysisErrorWithCleanupFailure(
                failure,
                stopped.error,
                operation,
              ),
            ),
      );
    }
    stdin.write(`${command}\necho ${marker}\n`);
    const captured = await waitForCommandFrames(
      session,
      marker,
      timeoutMs,
      COMMAND_OUTPUT_LIMIT,
      signal,
      operation,
    );
    if (!captured.ok) {
      session.protocolError = {
        code:
          captured.error.kind === "cancelled"
            ? "command-cancelled"
            : captured.error.kind === "exited"
              ? "process-exited"
              : captured.error.kind === "failed"
                ? "output-correlation-failure"
                : "command-deadline",
        reason: "The rizin session command was interrupted.",
      };
      session.ready = false;
      const stopped = await this.#stop(session);
      const interruption = this.#interruption(
        operation,
        command,
        captured.error,
        timeoutMs,
      );
      return err(
        stopped.ok
          ? interruption
          : this.#retainCleanupFailure(
              session,
              analysisErrorWithCleanupFailure(
                interruption,
                stopped.error,
                operation,
              ),
            ),
      );
    }
    const capture = captured.value;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const stderr = Buffer.concat(session.commandStderr).toString("utf8");
    const command_logs =
      stderr.length > 0 ? [{ type: "stderr", message: stderr }] : [];
    const stderrTruncated = Boolean(session.commandStderrTruncated);
    const result: RizinCommandResult = {
      command,
      output: capture.output,
      output_truncated: capture.outputTruncated,
      ...(capture.outputInvalidUtf8
        ? { output_invalid_utf8: true as const }
        : {}),
      completion_status: capture.outputTruncated ? "unknown" : "complete",
      command_error: session.commandStderrFailure || commandFailed(stderr),
      command_code: null,
      command_logs,
      ...(stderrTruncated ? { command_stderr_truncated: true as const } : {}),
    };
    if (capture.outputTruncated) {
      session.ready = false;
      const stopped = await this.#stop(session);
      if (!stopped.ok) {
        const evidence = this.#evidence(session, operation, result);
        const failure = new AnalysisOutputError(
          operation,
          `${command} did not complete: ${sessionProtocolReason(session) ?? "Rizin command output exceeded its protocol limit."}`,
          {
            capturedOutput: {
              ...commandCapturedOutput(capture),
              stderr,
              truncated: capture.outputTruncated || stderrTruncated === true,
            },
            partialObservation: evidence,
          },
        );
        return err(
          this.#retainCleanupFailure(
            session,
            analysisErrorWithCleanupFailure(failure, stopped.error, operation),
          ),
        );
      }
    }
    return ok({
      result,
      evidence: this.#evidence(session, operation, result),
    });
  }

  #interruption(
    operation: string,
    command: string,
    interruption: RizinCommandInterruption,
    timeoutMs: number,
  ): AnalysisError {
    if (interruption.kind === "cancelled")
      return cancelledBy(
        operation,
        interruption.cause instanceof AnalysisCancelledError ||
          interruption.cause instanceof AbortSignal
          ? interruption.cause
          : OwnerCancellation.ownerClosed,
        {
          capturedOutput: commandCapturedOutput(interruption.capture),
          partialObservation: this.#evidenceFromCapture(
            operation,
            command,
            interruption.capture,
          ),
        },
      );
    if (interruption.kind === "timeout")
      return new AnalysisTimeoutError(operation, timeoutMs, {
        capturedOutput: commandCapturedOutput(interruption.capture),
        partialObservation: this.#evidenceFromCapture(
          operation,
          command,
          interruption.capture,
        ),
      });
    return new AnalysisOutputError(
      operation,
      `${command} did not complete: ${interruption.cause instanceof Error ? interruption.cause.message : "unknown error"}`,
      {
        capturedOutput: commandCapturedOutput(interruption.capture),
        partialObservation: this.#evidenceFromCapture(
          operation,
          command,
          interruption.capture,
        ),
      },
    );
  }

  #evidence(
    session: RizinAnalysisSession,
    operation: string,
    result: RizinCommandResult,
  ): Evidence {
    return createEvidence(
      unknownTarget("not-observed"),
      RIZIN_ANALYSIS_PROVIDER_IDENTITY,
      {
        predicateType: "rea.analysis.command-observation",
        operation,
        parameters: {
          session_id: session.id,
          command: result.command,
          caller_selected_path: session.callerSelectedPath,
          resolved_path: session.path,
        },
        result: {
          completion_status: result.completion_status,
          output_truncated: result.output_truncated,
          command_error: result.command_error,
        },
        rawResult: { ...result },
        authority: "controlled-replay",
        limitations: [
          session.digestVerified
            ? "The session target is the launch file hashed at session start; later commands are not bound to that identity."
            : "The session target was launched from the caller-selected path without a verified digest; later commands are not bound to that identity.",
        ],
      },
    );
  }

  #evidenceFromCapture(
    operation: string,
    command: string,
    capture: RizinCommandCapture,
  ): Evidence {
    return createEvidence(
      unknownTarget("not-observed"),
      RIZIN_ANALYSIS_PROVIDER_IDENTITY,
      {
        predicateType: "rea.analysis.command-observation",
        operation,
        parameters: { command },
        result: {
          completion_status: "unknown",
          output_truncated: capture.outputTruncated,
          command_error: false,
        },
        rawResult: {
          command,
          output: capture.output,
          output_truncated: capture.outputTruncated,
          ...(capture.outputInvalidUtf8 ? { output_invalid_utf8: true } : {}),
          completion_status: "unknown",
        },
        authority: "controlled-replay",
        limitations: [
          "The command was interrupted; retained output is partial and completion is unknown.",
        ],
      },
    );
  }

  status(sessionId: string): RizinAnalysisSessionStatus | undefined {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return undefined;
    const stderr = Buffer.concat(session.recentStderr).toString("utf8");
    return {
      session_id: session.id,
      state:
        session.ready &&
        !session.closing &&
        !session.exited &&
        session.protocolError === undefined
          ? "ready"
          : "closed",
      caller_selected_path: session.callerSelectedPath,
      resolved_path: session.path,
      recent_output: [...session.history],
      recent_stderr: session.recentStderrTruncated ? `…${stderr}` : stderr,
      output_invalid_utf8: session.invalidUtf8Observed,
      protocol_error: session.protocolError?.reason ?? null,
    };
  }

  async close(sessionId: string): Promise<Result<null, AnalysisError>> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return ok(null);
    return this.#stop(session);
  }

  async closeAll(): Promise<void> {
    this.#closingAll = true;
    for (const controller of this.#startControllers)
      controller.abort(OwnerCancellation.ownerClosed);
    await Promise.allSettled([...this.#starts]);
    const sessions = [...this.#sessions.values()];
    const outcomes = await Promise.allSettled(
      sessions.map((session) => this.#stop(session)),
    );
    const failures = outcomes.flatMap((outcome) =>
      outcome.status === "rejected"
        ? [outcome.reason]
        : outcome.value.ok
          ? []
          : [outcome.value.error],
    );
    const retained = await this.retryCleanupFailures();
    if (!retained.ok) failures.push(retained.error);
    else failures.length = 0;
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        "Rizin session cleanup remains incomplete",
      );
  }

  async retryCleanupFailures(): Promise<Result<null, AnalysisError>> {
    const failures: AnalysisError[] = [];
    for (const session of [...this.#retainedCleanup]) {
      const closed = await this.#stop(session);
      if (!closed.ok) failures.push(closed.error);
    }
    for (const directory of [...this.#retainedSnapshotDirectories]) {
      if (await removeSnapshotDirectory(directory)) {
        this.#retainedSnapshotDirectories.delete(directory);
        continue;
      }
      failures.push(
        new AnalysisOutputError(
          "rizin_session_cleanup",
          `The temporary artifact snapshot ${directory} could not be removed.`,
          {
            cleanupOnly: true,
            cleanup: snapshotCleanupObservation(directory),
          },
        ),
      );
    }
    if (failures.length === 0) return ok(null);
    return err(
      failures.length === 1
        ? failures[0]!
        : new AnalysisOutputError(
            "rizin_session_cleanup",
            failures.map((failure) => failure.message).join("; "),
          ),
    );
  }

  async #stop(
    session: RizinAnalysisSession,
  ): Promise<Result<null, AnalysisError>> {
    if (session.closing && !this.#sessions.has(session.id)) return ok(null);
    session.closing = true;
    session.ready = false;
    try {
      session.launched.process.stdin?.write("q\n");
    } catch {}
    try {
      const stopped = await session.supervisor.stop({
        termination: { signal: "SIGTERM", graceMs: 500 },
      });
      if (stopped.status === "incomplete") {
        this.#retainedCleanup.add(session);
        return err(
          this.#retainCleanupFailure(
            session,
            new AnalysisOutputError(
              "close_rizin_session",
              `Rizin process cleanup could not be verified: ${stopped.reason}`,
              {
                cleanupOnly: true,
                cleanup: {
                  reason: `Rizin process cleanup could not be verified: ${stopped.reason}`,
                  resources: this.#cleanupResources(session),
                },
              },
            ),
          ),
        );
      }
      const snapshotRemoved = await removeSnapshotDirectory(
        session.snapshotDirectory,
      );
      if (!snapshotRemoved && session.snapshotDirectory !== undefined) {
        this.#retainedCleanup.add(session);
        return err(
          this.#retainCleanupFailure(
            session,
            new AnalysisOutputError(
              "close_rizin_session",
              `Rizin process cleanup succeeded, but the artifact snapshot ${session.snapshotDirectory} could not be removed.`,
              {
                cleanupOnly: true,
                cleanup: {
                  reason: `The temporary artifact snapshot ${session.snapshotDirectory} could not be removed.`,
                  resources: [session.id, session.snapshotDirectory],
                },
              },
            ),
          ),
        );
      }
      this.#retainedCleanup.delete(session);
      this.#sessions.delete(session.id);
      for (const claim of session.cleanupReleaseClaims) claim.release();
      session.cleanupReleaseClaims.clear();
      return ok(null);
    } catch (cause) {
      this.#retainedCleanup.add(session);
      return err(
        this.#retainCleanupFailure(
          session,
          new AnalysisOutputError(
            "close_rizin_session",
            `Rizin process cleanup failed: ${cause instanceof Error ? cause.message : "unknown error"}`,
            {
              cause,
              cleanupOnly: true,
              cleanup: {
                reason: `Rizin process cleanup failed: ${cause instanceof Error ? cause.message : "unknown error"}`,
                resources: this.#cleanupResources(session),
              },
            },
          ),
        ),
      );
    }
  }

  #cleanupResources(session: RizinAnalysisSession): string[] {
    const pid = session.launched.ownership.leaderPid;
    return [
      session.id,
      ...(pid === undefined || pid === null ? [] : [`pid:${String(pid)}`]),
      ...(session.snapshotDirectory === undefined
        ? []
        : [session.snapshotDirectory]),
    ];
  }

  #retainCleanupFailure(
    session: RizinAnalysisSession,
    failure: AnalysisError,
  ): AnalysisError {
    const claim = cleanupClaim();
    session.cleanupReleaseClaims.add(claim);
    return failure.bindCleanupReleaseClaim(claim);
  }

  #receive(session: RizinAnalysisSession, chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const boundary = chunk.indexOf(0, offset);
      const end = boundary < 0 ? chunk.length : boundary;
      const nextOffset = boundary + 1;
      if (boundary >= 0 && nextOffset <= offset) {
        this.#failProtocol(
          session,
          "Rizin frame parser failed to advance past a NUL delimiter.",
        );
        return;
      }
      const piece = chunk.subarray(offset, end);
      if (session.discardingOversizedFrame) {
        if (boundary < 0) return;
        session.discardingOversizedFrame = false;
        offset = nextOffset;
        continue;
      }
      if (session.bufferedFrameBytes + piece.length > MAX_FRAME_BYTES) {
        session.protocolError ??= {
          code: "output-correlation-failure",
          reason: `Rizin emitted a NUL frame exceeding the ${String(MAX_FRAME_BYTES)} byte protocol limit.`,
        };
        session.historyTruncated = true;
        const remainingBytes = MAX_FRAME_BYTES - session.bufferedFrameBytes;
        if (remainingBytes > 0) {
          session.frameChunks.push(
            Buffer.from(piece.subarray(0, remainingBytes)),
          );
          session.bufferedFrameBytes += remainingBytes;
        }
        const captured = bufferedRizinFrame(session, true);
        session.frameChunks = [];
        session.bufferedFrameBytes = 0;
        if (boundary < 0) session.discardingOversizedFrame = true;
        this.#deliverFrame(session, captured.frame, captured.bytes);
        if (boundary < 0) return;
        offset = nextOffset;
        continue;
      }
      if (boundary >= 0 && session.frameChunks.length === 0) {
        const captured = decodeRizinFrameBytes(session, piece, false);
        this.#deliverFrame(session, captured.frame, captured.bytes);
        offset = nextOffset;
        continue;
      }
      if (piece.length > 0) {
        session.frameChunks.push(
          piece.length === chunk.length ? chunk : Buffer.from(piece),
        );
        session.bufferedFrameBytes += piece.length;
      }
      if (boundary < 0) return;
      const captured = bufferedRizinFrame(session, false);
      session.frameChunks = [];
      session.bufferedFrameBytes = 0;
      this.#deliverFrame(session, captured.frame, captured.bytes);
      offset = nextOffset;
    }
  }

  #deliverFrame(
    session: RizinAnalysisSession,
    frame: RizinFrame,
    frameBytes: number,
  ): void {
    const history = utf8HeadExcerpt(frame.text, MAX_RECENT_FRAME_BYTES);
    session.history.push(
      frame.truncated || history.truncated
        ? `${history.text}[recent frame truncated]`
        : history.text,
    );
    if (session.history.length > MAX_HISTORY_FRAMES) {
      session.history.splice(0, session.history.length - MAX_HISTORY_FRAMES);
      session.historyTruncated = true;
    }
    const waiter = session.frameWaiters.shift();
    if (waiter !== undefined) {
      waiter.resolve(frame);
      return;
    }
    const queueChargeBytes = Math.max(
      frameBytes,
      MIN_QUEUED_FRAME_CHARGE_BYTES,
    );
    if (
      session.frames.size >= MAX_QUEUED_FRAMES ||
      session.queuedFrameBytes + queueChargeBytes > MAX_QUEUED_FRAME_BYTES
    ) {
      session.commandOutputDropped = true;
      this.#failProtocol(
        session,
        `Rizin produced unsolicited frames exceeding the bounded queue limit of ${String(MAX_QUEUED_FRAMES)} frames or ${String(MAX_QUEUED_FRAME_BYTES)} bytes.`,
      );
      return;
    }
    session.frames.push({ frame, queueChargeBytes });
    session.queuedFrameBytes += queueChargeBytes;
  }

  #failProtocol(session: RizinAnalysisSession, reason: string): void {
    session.protocolError = {
      code: "output-correlation-failure",
      reason,
    };
    for (const waiter of session.frameWaiters.splice(0))
      waiter.reject(new RizinProcessExitError(reason));
  }
}
