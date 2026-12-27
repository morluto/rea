import { readRuntimeSetting } from "../config/runtimeAnalysisSettings.js";
import {
  createRizinCommandEvidence,
  createRizinCommandTimeoutEvidence,
  MAX_FRAME_BYTES,
  MAX_QUEUED_FRAME_BYTES,
  MAX_QUEUED_FRAMES,
  rizinCaptureStoppedSentence,
  type RizinCommandCapture,
  type RizinCommandInterruption,
  type RizinDebugCommandResult,
  type RizinLaunchProvenance,
} from "./RizinDebugEvidence.js";
import {
  bufferedRizinFrame,
  CLEANUP_COMMAND_TIMEOUT_MS,
  decodeRizinFrameBytes,
  hasUnclaimedRizinFrames,
  rizinCancellationReason,
  RizinProcessExitError,
  waitForCommandFrames,
  waitForFrame,
  type RizinFrame,
} from "./RizinDebugFrames.js";
import { waitForCommandTurn } from "../process/AbortablePromise.js";
import { randomUUID } from "node:crypto";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisTimeoutError,
  cancelledBy,
  isAborted,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import {
  RIZIN_DEBUG_SESSION_TOOLS,
  type DebuggerSessionStop,
  type DebuggerSessionStopCode,
  stoppedDebuggerSessionError,
  unknownDebuggerSessionError,
} from "../domain/debuggerSessionErrors.js";
import type {
  AnalysisError,
  AnalysisErrorOptions,
} from "../domain/analysisErrorBase.js";
import {
  analysisErrorWithCleanupDependencies,
  analysisErrorWithCleanupFailure,
} from "../domain/analysisErrorCleanup.js";
import { AnalysisCleanupRelease } from "../domain/analysisCleanupRelease.js";
import type { Evidence } from "../domain/evidence.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
  type SpawnedOwnedProviderProcess,
} from "../process/ProviderProcess.js";
import { cleanupOwnedProcessGroup } from "../process/ProcessOwnership.js";
import {
  debuggerConstructionLimits,
  effectiveDebuggerCommandDeadline,
  effectiveDebuggerCommandOutput,
  type DebuggerAdmissionLimit,
} from "../config/debuggerSessionLimits.js";
import {
  debuggerAdmissionRecovery,
  debuggerResourceConstraintError,
} from "../process/ownedDebuggerSession.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { utf8HeadExcerpt } from "../domain/utf8HeadExcerpt.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { FifoQueue } from "../kernel/FifoQueue.js";
import {
  rizinExecutableResolver,
  rizinLookupFailure,
} from "./RizinExecutable.js";
import type { BoundedProviderExecutableLookup } from "../process/ProviderExecutable.js";

const STARTUP_TIMEOUT_MS = 30_000;
const MIN_QUEUED_FRAME_CHARGE_BYTES = 64;
const MAX_RECENT_FRAME_BYTES = 16 * 1024;
const MAX_DIAGNOSTIC_BYTES = 64 * 1024;

export const RIZIN_DEBUG_PLATFORMS: readonly NodeJS.Platform[] = [
  "linux",
  "darwin",
  "win32",
];

interface RizinDebugSession {
  readonly id: string;
  readonly launched: SpawnedOwnedProviderProcess;
  readonly supervisor: ProviderProcessSupervisor;
  readonly frames: FifoQueue<{
    readonly frame: RizinFrame;
    readonly queueChargeBytes: number;
  }>;
  readonly frameWaiters: Array<{
    readonly resolve: (frame: RizinFrame) => void;
    readonly reject: (cause: Error) => void;
  }>;
  readonly backend: string | null;
  readonly launchProvenance: RizinLaunchProvenance;
  pendingCommandCount: number;
  invalidUtf8Observed: boolean;
  closing: boolean;
  readonly history: string[];
  queuedFrameBytes: number;
  historyTruncated: boolean;
  frameChunks: Buffer[];
  bufferedFrameBytes: number;
  ready: boolean;
  closeRequested: boolean;
  exited: boolean;
  commandTail: Promise<void>;
  protocolError: DebuggerSessionStop | undefined;
  stopReason: DebuggerSessionStop | undefined;
  commandCaptureActive: boolean;
  commandOutputDropped: boolean;
  discardingOversizedFrame: boolean;
  cleanupFailures: Set<AnalysisError>;
  cleanupRelease: AnalysisCleanupRelease | undefined;
  stopAttempt: Promise<RizinStopOutcome> | undefined;
}

interface RizinStopOutcome {
  readonly incomplete: boolean;
  readonly reason: string | undefined;
}

export class RizinDebugSessionManager {
  readonly #sessions = new Map<string, RizinDebugSession>();
  readonly #startSignals = new Set<AbortController>();
  #activeStarts = 0;
  readonly #startDrainWaiters: Array<() => void> = [];
  #closingAll = false;
  #reservations = 0;
  readonly #environment: Readonly<NodeJS.ProcessEnv>;
  readonly #commandName: string;
  readonly #resolveExecutableBounded: BoundedProviderExecutableLookup;
  readonly #launchCommandDeadline: DebuggerAdmissionLimit;
  readonly #startupTimeoutMs: number;
  readonly #maxSessions: DebuggerAdmissionLimit;
  readonly #maxPendingCommands: DebuggerAdmissionLimit;
  readonly #launchCommandOutput: DebuggerAdmissionLimit;
  readonly #platform: NodeJS.Platform;
  readonly #spawnProcess: typeof spawnOwnedProviderProcess;

  constructor(
    environment: Readonly<NodeJS.ProcessEnv> = process.env,
    options: {
      /** @internal Test seam; production callers should use the 30 s default. */
      readonly startupTimeoutMs?: number;
      readonly platform?: NodeJS.Platform;
      readonly spawnProcess?: typeof spawnOwnedProviderProcess;
      readonly resolveExecutableBounded?: BoundedProviderExecutableLookup;
    } = {},
  ) {
    this.#environment = { ...environment };
    this.#commandName = environment.REA_RIZIN_COMMAND ?? "rizin";
    const limits = debuggerConstructionLimits(this.#environment);
    this.#launchCommandDeadline = limits.commandDeadline;
    this.#startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
    this.#maxSessions = limits.maxSessions;
    this.#maxPendingCommands = limits.maxPendingCommands;
    this.#launchCommandOutput = limits.maxCommandOutputBytes;
    this.#platform = options.platform ?? HOST_PLATFORM.platform;
    this.#spawnProcess = options.spawnProcess ?? spawnOwnedProviderProcess;
    this.#resolveExecutableBounded =
      options.resolveExecutableBounded ??
      rizinExecutableResolver(this.#platform);
  }

  get #commandDeadline(): DebuggerAdmissionLimit {
    return effectiveDebuggerCommandDeadline(
      this.#launchCommandDeadline,
      this.#environment,
    );
  }
  get #frameTimeoutMs(): number {
    return this.#commandDeadline.value;
  }
  get #commandOutput(): DebuggerAdmissionLimit {
    return effectiveDebuggerCommandOutput(
      this.#launchCommandOutput,
      this.#environment,
    );
  }

  async start(
    input: { readonly path: string; readonly backend?: string },
    signal?: AbortSignal,
  ): Promise<
    Result<
      { readonly session_id: string; readonly backend: string | null },
      AnalysisError
    >
  > {
    if (this.#closingAll)
      return err(
        cancelledBy("start_rizin_debug_session", OwnerCancellation.ownerClosed),
      );
    const owned = new AbortController();
    const onCallerAbort = (): void => owned.abort(signal?.reason);
    if (signal === undefined) this.#startSignals.add(owned);
    else {
      if (signal.aborted) owned.abort(signal.reason);
      else signal.addEventListener("abort", onCallerAbort);
      this.#startSignals.add(owned);
    }
    this.#activeStarts += 1;
    try {
      return await this.#start(input, owned.signal);
    } finally {
      this.#activeStarts -= 1;
      this.#startSignals.delete(owned);
      signal?.removeEventListener("abort", onCallerAbort);
      if (this.#activeStarts === 0) {
        const waiters = this.#startDrainWaiters.splice(0);
        for (const waiter of waiters) waiter();
      }
    }
  }

  async #start(
    input: { readonly path: string; readonly backend?: string },
    signal: AbortSignal,
  ): Promise<
    Result<
      { readonly session_id: string; readonly backend: string | null },
      AnalysisError
    >
  > {
    if (isAborted(signal))
      return err(cancelledBy("start_rizin_debug_session", signal));
    const occupied = this.#sessions.size + this.#reservations;
    if (occupied >= this.#maxSessions.value)
      return err(
        debuggerResourceConstraintError(
          "start_rizin_debug_session",
          "memory",
          `Rizin session capacity reached (${String(this.#maxSessions.value)} sessions).`,
          "Close a Rizin debug session before starting another; a stopped session that rizin_debug_session_status reports closed still holds its slot until close_rizin_debug_session releases it.",
          this.#maxSessions,
          {
            max_sessions: this.#maxSessions.value,
            active_or_reserved_sessions: occupied,
          },
        ),
      );
    this.#reservations += 1;
    let released = false;
    const releaseReservation = (): void => {
      if (released) return;
      released = true;
      this.#reservations -= 1;
    };
    try {
      return await this.#startReserved(input, signal, releaseReservation);
    } finally {
      releaseReservation();
    }
  }

  async #startReserved(
    input: { readonly path: string; readonly backend?: string },
    signal: AbortSignal,
    releaseReservation: () => void,
  ): Promise<
    Result<
      { readonly session_id: string; readonly backend: string | null },
      AnalysisError
    >
  > {
    if (!RIZIN_DEBUG_PLATFORMS.includes(this.#platform))
      return err(
        new AnalysisCapabilityUnavailableError(
          "rizin",
          "start_rizin_debug_session",
          `Rizin debug sessions are verified on Linux, macOS and Windows; the ${this.#platform} platform is not supported yet.`,
          {
            retry: "never",
            remediationAction:
              "Run REA on Linux, macOS or Windows; other hosts are not verified for target execution.",
          },
        ),
      );
    if (isAborted(signal))
      return err(cancelledBy("start_rizin_debug_session", signal));
    const resolved = await this.#resolveExecutableBounded(
      this.#commandName,
      this.#environment,
      signal,
    );
    if (signal.aborted)
      return err(cancelledBy("start_rizin_debug_session", signal));
    if (!resolved.ok)
      return err(
        rizinLookupFailure(
          "start_rizin_debug_session",
          this.#commandName,
          resolved.error,
        ),
      );
    const id = randomUUID();
    const resolvedPath = absoluteCallerPath(input.path);
    const launchProvenance: RizinLaunchProvenance = {
      caller_selected_path: input.path,
      resolved_path: resolvedPath,
    };
    const arguments_ = [
      "-N",
      "-q",
      "-e",
      "scr.color=0",
      "-e",
      "scr.utf8=0",
      "-e",
      "dbg.exitkills=true",
      ...(input.backend === undefined ? [] : ["-D", input.backend]),
      "-d",
      "-0",
      resolvedPath,
    ];
    let launched: SpawnedOwnedProviderProcess;
    try {
      launched = await this.#spawnProcess({
        command: resolved.value,
        arguments: arguments_,
        hostEnvironment: this.#environment,
        runId: id,
        stdin: "pipe",
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (cause) {
      if (isAborted(signal))
        return err(
          cancelledBy(
            "start_rizin_debug_session",
            rizinCancellationReason(signal, cause),
          ),
        );
      return err(
        new AnalysisCapabilityUnavailableError(
          "rizin",
          "start_rizin_debug_session",
          cause instanceof Error
            ? cause.message
            : "Unable to start Rizin debugger",
        ),
      );
    }
    const session: RizinDebugSession = {
      id,
      launched,
      launchProvenance,
      backend: input.backend ?? null,
      pendingCommandCount: 0,
      invalidUtf8Observed: false,
      closing: false,
      supervisor: new ProviderProcessSupervisor(
        {
          ...launched,
          ownsProcessLifetime: true,
          cleanup:
            launched.cleanup ??
            (() => cleanupOwnedProcessGroup(launched.ownership)),
        },
        { captureStdout: false, maxDiagnosticBytes: MAX_DIAGNOSTIC_BYTES },
      ),
      frames: new FifoQueue(),
      frameWaiters: [],
      history: [],
      queuedFrameBytes: 0,
      historyTruncated: false,
      frameChunks: [],
      bufferedFrameBytes: 0,
      ready: false,
      closeRequested: false,
      exited: false,
      commandTail: Promise.resolve(),
      protocolError: undefined,
      stopReason: undefined,
      commandCaptureActive: false,
      commandOutputDropped: false,
      discardingOversizedFrame: false,
      cleanupFailures: new Set(),
      cleanupRelease: undefined,
      stopAttempt: undefined,
    };
    this.#sessions.set(id, session);
    releaseReservation();
    launched.process.stdout?.on("data", (chunk: Buffer | string) =>
      this.#receive(session, Buffer.from(chunk)),
    );
    launched.process.stdin?.on("error", (cause: Error) =>
      this.#failProtocol(
        session,
        "input-stream-failure",
        `Rizin stdin stream failed: ${cause.message}`,
      ),
    );
    launched.process.stdin?.once("close", () => {
      if (!session.exited && session.protocolError === undefined)
        this.#failProtocol(
          session,
          "input-stream-failure",
          "Rizin stdin stream closed unexpectedly.",
        );
    });
    launched.process.once("exit", () => {
      session.exited = true;
      for (const waiter of session.frameWaiters)
        waiter.reject(new RizinProcessExitError());
      session.frameWaiters.length = 0;
    });
    try {
      await waitForFrame(session, this.#startupTimeoutMs, signal);
      // Let process and stream lifecycle notifications queued alongside the
      // initial frame run before publishing the session as ready.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (isAborted(signal))
        throw cancelledBy("start_rizin_debug_session", signal);
      if (session.exited)
        throw new RizinProcessExitError("Rizin exited during startup.");
      if (session.protocolError !== undefined)
        throw new Error(session.protocolError.reason);
      session.ready = true;
      return ok({ session_id: id, backend: input.backend ?? null });
    } catch (caught) {
      const protocolFailure = session.protocolError;
      const stopped = await this.#stopSession(session);
      const capturedOutput = this.#startupCapturedOutput(session);
      if (!stopped.incomplete) this.#sessions.delete(id);
      let primary: AnalysisError;
      if (isAborted(signal) || caught instanceof AnalysisCancelledError)
        primary = cancelledBy(
          "start_rizin_debug_session",
          rizinCancellationReason(signal, caught),
          { capturedOutput },
        );
      else if (protocolFailure !== undefined)
        primary = new AnalysisCapabilityUnavailableError(
          "rizin",
          "start_rizin_debug_session",
          protocolFailure.reason,
          {
            cause: caught,
            capturedOutput,
            diagnostics: { session_stop: protocolFailure.code },
          },
        );
      else if (caught instanceof RizinProcessExitError)
        primary = new AnalysisCapabilityUnavailableError(
          "rizin",
          "start_rizin_debug_session",
          caught.message,
          { cause: caught, capturedOutput },
        );
      else
        primary = new AnalysisTimeoutError(
          "start_rizin_debug_session",
          this.#startupTimeoutMs,
          {
            cause: caught,
            capturedOutput,
            remediationAction:
              "Retry the request; Rizin session startup has a fixed deadline.",
          },
        );
      const error = this.#finalizeFailure(
        session,
        "start_rizin_debug_session",
        primary,
        stopped,
        signal,
      );
      return err(error);
    }
  }

  async execute(
    sessionId: string,
    command: string,
    signal?: AbortSignal,
  ): Promise<
    Result<
      { readonly result: RizinDebugCommandResult; readonly evidence: Evidence },
      AnalysisError
    >
  > {
    const session = this.#sessions.get(sessionId);
    if (session === undefined)
      return err(
        unknownDebuggerSessionError(
          RIZIN_DEBUG_SESSION_TOOLS,
          "rizin_debug_command",
        ),
      );
    const stopped = this.#stopReason(session);
    if (stopped !== undefined)
      return err(
        stoppedDebuggerSessionError(
          RIZIN_DEBUG_SESSION_TOOLS,
          "rizin_debug_command",
          stopped,
        ),
      );
    if (isAborted(signal))
      return err(cancelledBy("rizin_debug_command", signal));
    if (session.pendingCommandCount >= this.#maxPendingCommands.value)
      return err(
        debuggerResourceConstraintError(
          "rizin_debug_command",
          "transport",
          `Rizin command queue capacity reached (${String(this.#maxPendingCommands.value)} pending commands).`,
          "Wait for a Rizin debug command on this session to finish, then retry.",
          this.#maxPendingCommands,
          {
            max_pending_commands: this.#maxPendingCommands.value,
            active_or_queued_commands: session.pendingCommandCount,
          },
        ),
      );
    const accepted = readRuntimeSetting(() => ({
      deadline: this.#commandDeadline,
      output: this.#commandOutput,
    }));
    if (!accepted.ok) return accepted;
    const { deadline: acceptedDeadline, output: acceptedOutput } =
      accepted.value;
    session.pendingCommandCount += 1;
    let release: (() => void) | undefined;
    let acquired = false;
    let commandSent = false;
    let commandCapture: RizinCommandCapture | undefined;
    let interruption: RizinCommandInterruption | undefined;
    const commandResult = (
      capture: RizinCommandCapture,
      completion: "complete" | "unknown",
    ): RizinDebugCommandResult => ({
      command,
      output: capture.output,
      output_scope: "command_and_interleaved_session_output",
      output_truncated: capture.outputTruncated,
      completion_status: completion,
      backend: session.backend,
      ...(capture.outputInvalidUtf8
        ? { output_invalid_utf8: true as const }
        : {}),
    });
    const previous = session.commandTail;
    session.commandTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await waitForCommandTurn(previous, signal, "rizin_debug_command");
      acquired = true;
      if (isAborted(signal))
        return err(cancelledBy("rizin_debug_command", signal));
      const stoppedWhileQueued = this.#stopReason(session);
      if (stoppedWhileQueued !== undefined)
        return err(
          stoppedDebuggerSessionError(
            RIZIN_DEBUG_SESSION_TOOLS,
            "rizin_debug_command",
            stoppedWhileQueued,
          ),
        );
      if (hasUnclaimedRizinFrames(session)) {
        const message =
          "Unsolicited Rizin frames arrived before a command; command output can no longer be safely correlated.";
        this.#failProtocol(session, "output-correlation-failure", message);
        return err(
          await this.#stopAfterProtocolFailure(
            session,
            { code: "output-correlation-failure", reason: message },
            undefined,
            { signal, commandTurnHeld: true },
          ),
        );
      }
      const marker = `__REA_COMMAND_COMPLETE_${randomUUID().replaceAll("-", "")}__`;
      commandSent = true;
      session.commandCaptureActive = true;
      session.commandOutputDropped = false;
      const stdin = session.launched.process.stdin;
      if (
        stdin === null ||
        stdin === undefined ||
        stdin.destroyed ||
        !stdin.writable
      ) {
        this.#failProtocol(
          session,
          "input-stream-failure",
          "Rizin stdin stream is closed.",
        );
      } else {
        try {
          stdin.write(
            `${command}\necho ${marker}\n`,
            "utf8",
            (cause?: Error | null) => {
              if (cause)
                this.#failProtocol(
                  session,
                  "input-stream-failure",
                  `Rizin stdin write failed: ${cause.message}`,
                );
            },
          );
        } catch (cause) {
          this.#failProtocol(
            session,
            "input-stream-failure",
            `Rizin stdin write failed: ${cause instanceof Error ? cause.message : "unknown error"}`,
          );
        }
      }
      const received = await waitForCommandFrames(
        session,
        marker,
        acceptedDeadline.value,
        acceptedOutput,
        signal,
      );
      commandCapture = received.ok ? received.value : received.error.capture;
      if (!received.ok) {
        interruption = received.error;
        throw interruption.cause;
      }
      const captured = received.value;
      if (isAborted(signal)) throw cancelledBy("rizin_debug_command", signal);
      // Only a truncated capture stops the session here.
      let stoppedOutcome: RizinStopOutcome | undefined;
      let cleanupFailure: string | undefined;
      if (captured.outputTruncated) {
        stoppedOutcome = await this.#stopSession(session);
        session.stopReason ??= {
          code: "output-correlation-failure",
          reason:
            "Rizin command output exceeded the configured limit; the owned session was stopped because output can no longer be correlated safely.",
        };
        if (stoppedOutcome.incomplete)
          cleanupFailure = stoppedOutcome.reason ?? "unknown cleanup failure";
      }
      const result = commandResult(
        captured,
        captured.outputTruncated ? "unknown" : "complete",
      );
      const evidence = createRizinCommandEvidence({
        sessionId,
        command,
        result,
        launchProvenance: session.launchProvenance,
        limitations: [
          "Rizin commands and debugger effects depend on the loaded IO plugin and target.",
          "Output contains all NUL frames through an explicit command-completion marker; backend output interleaved before that marker cannot be distinguished from command output.",
          ...(captured.outputTruncated
            ? [
                rizinCaptureStoppedSentence(
                  captured.outputLimit,
                  acceptedOutput,
                  cleanupFailure,
                ),
              ]
            : []),
          "The command is unrestricted and may access local files, the shell, network, or mutate the target.",
        ],
      });
      return this.#finalizeCommandObservation(
        session,
        { result, evidence },
        stoppedOutcome,
        signal,
      );
    } catch (cause) {
      const partialResult =
        commandCapture === undefined
          ? undefined
          : commandResult(commandCapture, "unknown");
      const capturedOutput =
        commandCapture === undefined
          ? undefined
          : {
              stdout: commandCapture.output,
              stderr: "",
              truncated: commandCapture.outputTruncated,
            };
      const partialEvidence = (
        limitations: readonly string[],
      ): Evidence | undefined =>
        partialResult === undefined
          ? undefined
          : createRizinCommandEvidence({
              sessionId,
              command,
              result: partialResult,
              launchProvenance: session.launchProvenance,
              limitations,
            });
      if (isAborted(signal) || cause instanceof AnalysisCancelledError) {
        if (!commandSent)
          return err(
            cancelledBy(
              "rizin_debug_command",
              rizinCancellationReason(signal, cause),
            ),
          );
        session.protocolError = {
          code: "command-cancelled",
          reason:
            "A Rizin command was cancelled; the owned session was stopped because command output can no longer be correlated safely.",
        };
        const stopped = await this.#stopSession(session);
        const evidence = partialEvidence([
          "The Rizin command was cancelled; collected frame output is partial and command completion is unknown.",
          stopped.incomplete
            ? `The owned debugger session remains retained because cleanup could not be verified: ${stopped.reason}`
            : "The owned debugger session was stopped because command output can no longer be correlated safely.",
          "The command is unrestricted and may access local files, the shell, network, or mutate the target.",
        ]);
        const primary = cancelledBy(
          "rizin_debug_command",
          rizinCancellationReason(signal, cause),
          {
            ...(capturedOutput === undefined ? {} : { capturedOutput }),
            ...(evidence === undefined ? {} : { partialObservation: evidence }),
          },
        );
        return err(
          this.#finalizeFailure(
            session,
            "rizin_debug_command",
            primary,
            stopped,
            signal,
          ),
        );
      }
      if (session.protocolError !== undefined) {
        const protocolFailure = session.protocolError;
        const stopped = await this.#stopSession(session);
        const evidence = partialEvidence(
          [
            protocolFailure.reason,
            "The Rizin protocol failed; retained command output is partial and completion is unknown.",
            stopped.incomplete
              ? `The owned debugger session remains retained because cleanup could not be verified: ${stopped.reason}`
              : "",
            "The command is unrestricted and may access local files, the shell, network, or mutate the target.",
          ].filter((line) => line.length > 0),
        );
        return err(
          await this.#stopAfterProtocolFailure(
            session,
            protocolFailure,
            cause,
            {
              commandTurnHeld: true,
              signal,
              stopped,
              ...(evidence === undefined
                ? {}
                : { partialObservation: evidence }),
            },
          ),
        );
      }
      if (interruption?.kind === "timeout") {
        session.protocolError = {
          code: "command-deadline",
          reason: `Rizin command timed out before its completion marker at ${String(acceptedDeadline.value)} ms (deadlineExpired). ${debuggerAdmissionRecovery(acceptedDeadline)} Output correlation is no longer safe.`,
        };
        const stopped = await this.#stopSession(session);
        const result = {
          ...commandResult(interruption.capture, "unknown"),
          output_truncated: true,
        };
        const evidence = createRizinCommandTimeoutEvidence({
          sessionId,
          command,
          result,
          deadline: acceptedDeadline,
          cleanupFailure: stopped.incomplete ? stopped.reason : undefined,
          launchProvenance: session.launchProvenance,
        });
        const primary = new AnalysisTimeoutError(
          "rizin_debug_command",
          acceptedDeadline.value,
          {
            partialObservation: evidence,
            remediationAction:
              "Retry the request; the command deadline follows the debugger command deadline setting.",
          },
        );
        return err(
          this.#finalizeFailure(
            session,
            "rizin_debug_command",
            primary,
            stopped,
            signal,
          ),
        );
      }
      if (interruption?.kind === "exited") {
        const result = commandResult(interruption.capture, "unknown");
        const stopped = await this.#stopSession(session);
        const evidence = createRizinCommandEvidence({
          sessionId,
          command,
          result,
          launchProvenance: session.launchProvenance,
          limitations: [
            "Rizin exited before the command-completion marker; retained frame output is partial and command completion is unknown.",
            stopped.incomplete
              ? `The owned debugger session remains retained because cleanup could not be verified: ${stopped.reason}`
              : "",
            "The command is unrestricted and may access local files, the shell, network, or mutate the target.",
          ].filter((line) => line.length > 0),
        });
        return this.#finalizeCommandObservation(
          session,
          { result, evidence },
          stopped,
          signal,
        );
      }
      const protocolFailureReason =
        "Rizin did not return the current command-completion marker; the session was stopped to prevent late output from being attributed to a later command.";
      session.protocolError = {
        code: "output-correlation-failure",
        reason: protocolFailureReason,
      };
      const stopped = await this.#stopSession(session);
      const evidence = partialEvidence(
        [
          protocolFailureReason,
          stopped.incomplete
            ? `The owned debugger session remains retained because cleanup could not be verified: ${stopped.reason}`
            : "",
          "The command is unrestricted and may access local files, the shell, network, or mutate the target.",
        ].filter((line) => line.length > 0),
      );
      const errorOptions = {
        cause,
        ...(evidence === undefined ? {} : { partialObservation: evidence }),
      };
      const primary = new AnalysisTimeoutError(
        "rizin_debug_command",
        this.#frameTimeoutMs,
        {
          ...errorOptions,
          remediationAction: `Retry the request; the command deadline defaults to ${String(this.#frameTimeoutMs)} ms and follows the debugger command deadline setting.`,
        },
      );
      return err(
        this.#finalizeFailure(
          session,
          "rizin_debug_command",
          primary,
          stopped,
          signal,
        ),
      );
    } finally {
      if (acquired) {
        session.commandCaptureActive = false;
        session.pendingCommandCount -= 1;
        release?.();
      } else
        void previous.then(() => {
          session.pendingCommandCount -= 1;
          release?.();
        });
    }
  }

  status(sessionId: string):
    | {
        readonly session_id: string;
        readonly state: "ready" | "closed";
        readonly recent_output: readonly string[];
        readonly recent_output_truncated: boolean;
        readonly diagnostics_truncated: boolean;
        readonly output_invalid_utf8: boolean;
        readonly closed_reason?: string;
        readonly closed_reason_code?: DebuggerSessionStopCode;
      }
    | undefined {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return undefined;
    const stopped = this.#stopReason(session);
    return {
      session_id: session.id,
      state: stopped === undefined ? "ready" : "closed",
      recent_output: [...session.history],
      recent_output_truncated: session.historyTruncated,
      diagnostics_truncated:
        session.supervisor.snapshot().diagnosticTruncated === true,
      output_invalid_utf8: session.invalidUtf8Observed,
      ...(stopped === undefined
        ? {}
        : { closed_reason: stopped.reason, closed_reason_code: stopped.code }),
    };
  }

  #stopReason(session: RizinDebugSession): DebuggerSessionStop | undefined {
    const diagnosed = session.stopReason ?? session.protocolError;
    if (diagnosed !== undefined) return diagnosed;
    if (this.#closingAll)
      return {
        code: "server-shutdown",
        reason: "REA is shutting down and closing every Rizin debug session.",
      };
    if (session.closeRequested)
      return {
        code: "close-requested",
        reason:
          "close_rizin_debug_session started releasing this session, and its owned cleanup has not completed.",
      };
    if (session.exited) {
      const { exitCode, signalCode } = session.launched.process;
      return {
        code: "process-exited",
        reason: `The Rizin process exited (exit code ${String(exitCode)}, signal ${String(signalCode)}); a command such as q!, or a crash, can end it.`,
      };
    }
    if (session.closing || !session.ready)
      return {
        code: "stopped",
        reason: "REA stopped this Rizin debug session.",
      };
    return undefined;
  }

  async close(
    sessionId: string,
  ): Promise<Result<{ readonly closed: true }, AnalysisError>> {
    if (this.#closingAll)
      return err(
        cancelledBy("close_rizin_debug_session", OwnerCancellation.ownerClosed),
      );
    const session = this.#sessions.get(sessionId);
    if (session === undefined)
      return err(
        unknownDebuggerSessionError(
          RIZIN_DEBUG_SESSION_TOOLS,
          "close_rizin_debug_session",
        ),
      );
    session.closeRequested = true;
    session.closing = true;
    const stopped = await this.#stopSession(session);
    if (stopped.incomplete)
      return err(
        this.#retainCleanupFailure(
          session,
          "close_rizin_debug_session",
          stopped.reason ?? "Owned Rizin debugger shutdown failed",
        ),
      );
    this.#sessions.delete(sessionId);
    return ok({ closed: true });
  }

  async retryCleanupFailures(): Promise<Result<null, AnalysisError>> {
    let failure: AnalysisError | undefined;
    for (const session of this.#sessions.values()) {
      if (session.cleanupFailures.size === 0) continue;
      const stopped = await this.#stopSession(session);
      if (stopped.incomplete)
        failure ??=
          [...session.cleanupFailures].at(-1) ??
          this.#retainCleanupFailure(
            session,
            "close_rizin_debug_session",
            stopped.reason ?? "Owned Rizin debugger shutdown failed",
          );
      else this.#sessions.delete(session.id);
    }
    for (const session of this.#sessions.values()) {
      if (session.cleanupFailures.size === 0) continue;
      failure ??= [...session.cleanupFailures].at(-1);
    }
    return failure === undefined ? ok(null) : err(failure);
  }

  async closeAll(): Promise<void> {
    this.#closingAll = true;
    for (const startSignal of this.#startSignals)
      startSignal.abort(OwnerCancellation.ownerClosed);
    if (this.#activeStarts > 0)
      await new Promise<void>((resolve) =>
        this.#startDrainWaiters.push(resolve),
      );
    const sessions = [...this.#sessions.values()];
    for (const session of sessions) session.closing = true;
    const outcomes = await Promise.allSettled(
      sessions.map((session) => this.#stopSession(session)),
    );
    const failures: unknown[] = [];
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status === "rejected") failures.push(outcome.reason);
      else if (outcome.status === "fulfilled" && outcome.value.incomplete)
        failures.push(
          this.#retainCleanupFailure(
            sessions[index]!,
            "close_rizin_debug_session",
            outcome.value.reason ?? "cleanup did not verify",
          ),
        );
      else this.#sessions.delete(sessions[index]!.id);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "Rizin cleanup remains incomplete");
  }

  async #stopSession(session: RizinDebugSession): Promise<RizinStopOutcome> {
    session.closing = true;
    if (session.stopAttempt !== undefined) return session.stopAttempt;
    session.stopAttempt = this.#stopProcess(session).then(
      (result) => {
        if (result.incomplete) {
          session.stopAttempt = undefined;
          return result;
        }
        session.cleanupRelease?.confirm();
        session.cleanupRelease = undefined;
        session.cleanupFailures.clear();
        return result;
      },
      (cause: unknown) => {
        session.stopAttempt = undefined;
        return { incomplete: true, reason: errorMessage(cause) };
      },
    );
    return session.stopAttempt;
  }

  async #stopProcess(session: RizinDebugSession): Promise<RizinStopOutcome> {
    const stdin = session.launched.process.stdin;
    if (
      stdin !== null &&
      stdin !== undefined &&
      stdin.writable &&
      !stdin.destroyed
    ) {
      try {
        stdin.write("q!\n");
      } catch {}
    }
    await this.#awaitExit(session, CLEANUP_COMMAND_TIMEOUT_MS);
    if (!session.exited && this.#platform === "darwin") {
      try {
        process.kill(-(session.launched.process.pid ?? 0), "SIGKILL");
      } catch {}
      await this.#awaitExit(session, CLEANUP_COMMAND_TIMEOUT_MS);
    }
    const stopped = await session.supervisor.stop();
    return stopped.status === "incomplete"
      ? { incomplete: true, reason: stopped.reason }
      : { incomplete: false, reason: undefined };
  }

  async #awaitExit(
    session: RizinDebugSession,
    timeoutMs: number,
  ): Promise<void> {
    if (session.exited) return;
    await new Promise<void>((resolve) => {
      const onExit = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        session.launched.process.off("exit", onExit);
        resolve();
      }, timeoutMs);
      session.launched.process.once("exit", onExit);
    });
  }

  #retainCleanupFailure(
    session: RizinDebugSession,
    operation: string,
    reason: string,
    options: AnalysisErrorOptions = {},
  ): AnalysisError {
    const message = `The owned Rizin debugger process could not be confirmed stopped: ${reason}`;
    if (Object.keys(options).length === 0) {
      const reused = [...session.cleanupFailures].find(
        (failure) =>
          failure instanceof AnalysisCapabilityUnavailableError &&
          failure.operation === operation,
      );
      if (reused !== undefined) return reused;
    }
    const failure = new AnalysisCapabilityUnavailableError(
      "rizin",
      operation,
      message,
      { ...options, cleanup: { reason, resources: [session.id] } },
    );
    session.cleanupRelease ??= new AnalysisCleanupRelease();
    session.cleanupRelease.bind(failure);
    session.cleanupFailures.add(failure);
    return failure;
  }

  #receive(session: RizinDebugSession, chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const boundary = chunk.indexOf(0, offset);
      const end = boundary < 0 ? chunk.length : boundary;
      const nextOffset = boundary + 1;
      if (boundary >= 0 && nextOffset <= offset) {
        this.#failProtocol(
          session,
          "output-correlation-failure",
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
        const message = `Rizin emitted a NUL frame exceeding the ${String(MAX_FRAME_BYTES)} byte (16 MiB) protocol limit. This release has no runtime override.`;
        if (!session.commandCaptureActive) {
          this.#failProtocol(session, "output-correlation-failure", message);
          return;
        }
        session.protocolError = {
          code: "output-correlation-failure",
          reason: message,
        };
        session.historyTruncated = true;
        const remainingBytes = MAX_FRAME_BYTES - session.bufferedFrameBytes;
        if (remainingBytes > 0) {
          session.frameChunks.push(
            Buffer.from(piece.subarray(0, remainingBytes)),
          );
          session.bufferedFrameBytes += remainingBytes;
        }
        if (boundary < 0) {
          session.discardingOversizedFrame = true;
          this.#deliverBufferedFrame(session, true);
          return;
        }
        this.#deliverBufferedFrame(session, true);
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
      this.#deliverBufferedFrame(session, false);
      offset = nextOffset;
    }
  }

  #deliverBufferedFrame(session: RizinDebugSession, truncated: boolean): void {
    const captured = bufferedRizinFrame(session, truncated);
    session.frameChunks = [];
    session.bufferedFrameBytes = 0;
    this.#deliverFrame(session, captured.frame, captured.bytes);
  }

  #startupCapturedOutput(session: RizinDebugSession) {
    const output = session.supervisor.snapshot();
    const partialFrame = bufferedRizinFrame(session, false).frame.text;
    const protocolOutput = [...session.history, partialFrame]
      .filter((frame) => frame.length > 0)
      .join("\n");
    const stdout = utf8HeadExcerpt(protocolOutput, MAX_DIAGNOSTIC_BYTES).text;
    return {
      stdout,
      stderr: output.stderr.text,
      truncated:
        session.historyTruncated ||
        protocolOutput.length > stdout.length ||
        output.diagnosticTruncated === true ||
        output.stdout.observedBytes > output.stdout.bytes ||
        output.stderr.observedBytes > output.stderr.bytes,
    };
  }

  #deliverFrame(
    session: RizinDebugSession,
    frame: RizinFrame,
    frameBytes: number,
  ): void {
    const history = utf8HeadExcerpt(frame.text, MAX_RECENT_FRAME_BYTES);
    const historyPrefix = history.text;
    const historyTruncated = history.truncated || frame.truncated;
    if (historyTruncated) session.historyTruncated = true;
    session.history.push(
      historyTruncated
        ? `${historyPrefix}[recent frame truncated]`
        : historyPrefix,
    );
    if (session.history.length > 64) {
      session.history.splice(0, session.history.length - 64);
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
      session.commandOutputDropped ||= session.commandCaptureActive;
      this.#failProtocol(
        session,
        "output-correlation-failure",
        `Rizin produced unsolicited frames exceeding the bounded queue limit of ${String(MAX_QUEUED_FRAMES)} frames or ${String(MAX_QUEUED_FRAME_BYTES)} bytes. This release has no runtime override.`,
      );
      return;
    }
    session.frames.push({ frame, queueChargeBytes });
    session.queuedFrameBytes += queueChargeBytes;
  }

  #failProtocol(
    session: RizinDebugSession,
    code: DebuggerSessionStopCode,
    message: string,
  ): void {
    session.protocolError = { code, reason: message };
    if (!session.commandCaptureActive) {
      session.frameChunks = [];
      session.bufferedFrameBytes = 0;
    }
    for (const waiter of session.frameWaiters)
      waiter.reject(new Error(message));
    session.frameWaiters.length = 0;
  }

  #finalizeCommandObservation(
    session: RizinDebugSession,
    observation: {
      readonly result: RizinDebugCommandResult;
      readonly evidence: Evidence;
    },
    stopped: RizinStopOutcome | undefined,
    signal?: AbortSignal,
  ): Result<typeof observation, AnalysisError> {
    if (isAborted(signal)) {
      const primary = cancelledBy(
        "rizin_debug_command",
        rizinCancellationReason(signal, undefined),
        {
          capturedOutput: {
            stdout: observation.result.output,
            stderr: "",
            truncated: observation.result.output_truncated,
          },
          partialObservation: observation.evidence,
        },
      );
      return err(
        this.#finalizeFailure(
          session,
          "rizin_debug_command",
          primary,
          stopped,
          signal,
        ),
      );
    }
    if (stopped === undefined || !stopped.incomplete) return ok(observation);
    const stop = this.#stopReason(session);
    const cleanup = this.#retainCleanupFailure(
      session,
      "rizin_debug_command",
      stopped.reason ?? "Owned Rizin debugger shutdown failed",
      { partialObservation: observation.evidence },
    );
    return err(
      cleanup.retainDiagnostics(
        stop === undefined ? {} : { diagnostics: { session_stop: stop.code } },
      ),
    );
  }

  #finalizeFailure(
    session: RizinDebugSession,
    operation: string,
    primary: AnalysisError,
    stopped: RizinStopOutcome | undefined,
    signal?: AbortSignal,
  ): AnalysisError {
    if (isAborted(signal) && !(primary instanceof AnalysisCancelledError))
      primary.retainSecondaryFailure(cancelledBy(operation, signal), {
        finalization_cancelled: true,
      });
    if (stopped === undefined || !stopped.incomplete) return primary;
    const cleanup = this.#retainCleanupFailure(
      session,
      operation,
      stopped.reason ?? "Owned Rizin debugger shutdown failed",
    );
    return analysisErrorWithCleanupDependencies(primary, cleanup, operation);
  }

  async #stopAfterProtocolFailure(
    session: RizinDebugSession,
    protocolFailure: DebuggerSessionStop,
    cause: unknown,
    options: {
      readonly commandTurnHeld?: boolean;
      readonly partialObservation?: Evidence;
      readonly signal?: AbortSignal | undefined;
      readonly stopped?: RizinStopOutcome;
    } = {},
  ): Promise<AnalysisError> {
    const stopped = options.stopped ?? (await this.#stopSession(session));
    const errorOptions = {
      cause,
      ...(options.partialObservation === undefined
        ? {}
        : { partialObservation: options.partialObservation }),
    };
    const primary = new AnalysisCapabilityUnavailableError(
      "rizin",
      "rizin_debug_command",
      protocolFailure.reason,
      { ...errorOptions, diagnostics: { session_stop: protocolFailure.code } },
    );
    return this.#finalizeFailure(
      session,
      "rizin_debug_command",
      primary,
      stopped,
      options.signal,
    );
  }
}
