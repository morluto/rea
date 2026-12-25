import { randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisTimeoutError,
  AnalysisOutputError,
  AnalysisCapabilityUnavailableError,
  cancelledBy,
  fixedCeilingConstraint,
  OwnerCancellation,
  isAborted,
  occupiedHostCapacityConstraint,
} from "../domain/analysisErrorCore.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import type {
  AnalysisCleanupReleaseClaim,
  AnalysisError,
  AnalysisErrorOptions,
} from "../domain/analysisErrorBase.js";
import { AnalysisError as AnalysisErrorClass } from "../domain/analysisErrorBase.js";
import { AnalysisCleanupRelease } from "../domain/analysisCleanupRelease.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { currentAnalysisOperationSnapshot } from "../domain/analysisOperationSnapshot.js";
import { unknownTarget } from "../domain/targetIdentity.js";
import { createEvidence, type Evidence } from "../domain/evidence.js";
import { ellipsisExcerpt } from "../domain/excerpt.js";
import { utf8TailExcerpt } from "../domain/utf8Excerpt.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import {
  DEFAULT_DEBUGGER_COMMAND_DEADLINE,
  parseDebuggerCommandDeadline,
  type DebuggerAdmissionLimit,
} from "../config/debuggerSessionLimits.js";
import { readRuntimeSetting } from "../config/runtimeAnalysisSettings.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { sha256File } from "../kernel/sha256File.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
  type SpawnedOwnedProviderProcess,
} from "../process/ProviderProcess.js";
import { cleanupOwnedProcessGroup } from "../process/ProcessOwnership.js";
import {
  resolveProviderExecutable,
  resolveWindowsProviderExecutableBounded,
  type ProviderExecutableLookupFailure,
} from "../process/resolveWindowsProviderExecutable.js";
import { configurableDeadlineGuidance } from "../process/ownedDebuggerSession.js";
import { retainProcessInspectionCleanup } from "../providers/OwnedCommandCleanup.js";
import { ArtifactResourceScope } from "../resources/index.js";
import { FifoQueue } from "../kernel/FifoQueue.js";
import { RADARE2_COMMAND_REPAIR } from "./Radare2Command.js";
import { R2_COMMAND_SETTING } from "./SuiteCommand.js";
import { projectRadare2DeliveryViews } from "./radare2CommandOutput.js";

const MAX_SESSIONS = 8;
const MAX_PENDING_COMMANDS = 16;
const CLEANUP_COMMAND_TIMEOUT_MS = 1_000;
const STARTUP_TIMEOUT_MS = 30_000;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_QUEUED_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_QUEUED_FRAMES = 4096;
const MIN_QUEUED_FRAME_CHARGE_BYTES = 64;
const MAX_HISTORY_FRAMES = 64;
const MAX_RECENT_FRAME_BYTES = 16 * 1024;
const MAX_DIAGNOSTIC_BYTES = 64 * 1024;
const MAX_RECENT_STDERR_BYTES = 4 * 1024;
const RECENT_STDERR_WINDOW_BYTES = MAX_RECENT_STDERR_BYTES + 4;
const MAX_FAILURE_FRAME_BYTES = 4096;
const MAX_REQUEST_LINE_BYTES = 4094;

const debugRunProfile = (): string =>
  ["stdout=/dev/null", "stdin=/dev/null"].join("\n");

export const RADARE2_SESSION_PROVIDER_IDENTITY = {
  id: "radare2.session",
  name: "Radare2 session",
  version: null,
} as const;

export interface Radare2CommandResult {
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
  readonly parsed?: JsonValue;
  readonly summary?: ReadonlyArray<JsonValue>;
}

interface R2Pipe2Reply {
  readonly res: string;
  readonly error: boolean;
  readonly code: number | null;
  readonly logs: Radare2CommandResult["command_logs"];
}

const isReplyLog = (
  value: unknown,
): value is Radare2CommandResult["command_logs"][number] => {
  if (typeof value !== "object" || value === null) return false;
  const log = value as Record<string, unknown>;
  return (
    typeof log.type === "string" &&
    typeof log.message === "string" &&
    (log.origin === undefined || typeof log.origin === "string")
  );
};

const parseR2Pipe2Reply = (text: string): R2Pipe2Reply | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const reply = parsed as Record<string, unknown>;
  const hasRes = typeof reply.res === "string";
  const isEnvelope =
    typeof reply.error === "boolean" &&
    typeof reply.code === "number" &&
    Number.isFinite(reply.code);
  if (!isEnvelope) return undefined;
  if (!hasRes && reply.error !== true) return undefined;
  return {
    res: typeof reply.res === "string" ? reply.res : "",
    error: reply.error === true,
    code:
      typeof reply.code === "number" && Number.isFinite(reply.code)
        ? reply.code
        : null,
    logs: Array.isArray(reply.logs)
      ? reply.logs.filter(isReplyLog).map((log) => ({
          type: log.type,
          message: log.message,
          ...(log.origin === undefined ? {} : { origin: log.origin }),
        }))
      : [],
  };
};

interface Radare2Frame {
  readonly text: string;
  readonly truncated: boolean;
  readonly invalidUtf8: boolean;
}

type StopOutcome =
  | {
      readonly status: "verified-cleanup";
      readonly directoryFailure?: AnalysisError;
    }
  | { readonly status: "incomplete"; readonly reason: string };

const sessionStopNote = (stopped: StopOutcome, why: string): string =>
  stopped.status === "incomplete"
    ? `The owned Radare2 session was to be stopped because ${why}, but its stop could not be confirmed.`
    : `The owned Radare2 session was stopped because ${why}.`;

interface Radare2Session {
  readonly id: string;
  readonly launched: SpawnedOwnedProviderProcess;
  readonly supervisor: ProviderProcessSupervisor;
  readonly callerSelectedPath: string;
  readonly resolvedPath: string;
  readonly frames: FifoQueue<{
    readonly frame: Radare2Frame;
    readonly queueChargeBytes: number;
  }>;
  readonly frameWaiters: Array<{
    readonly resolve: (frame: Radare2Frame) => void;
    readonly reject: (cause: Error) => void;
  }>;
  readonly history: string[];
  historyTruncated: boolean;
  queuedFrameBytes: number;
  frameChunks: Buffer[];
  bufferedFrameBytes: number;
  ready: boolean;
  exited: boolean;
  commandTail: Promise<void>;
  protocolError: string | undefined;
  commandCaptureActive: boolean;
  discardingOversizedFrame: boolean;
  readonly cleanupFailures: Set<AnalysisError>;
  cleanupRelease: AnalysisCleanupRelease | undefined;
  pendingCommandCount: number;
  invalidUtf8Observed: boolean;
  recentStderr: Buffer;
  recentStderrTruncated: boolean;
  readonly debugProfileDirectory?: string;
  readonly stagedTargetDirectory?: string;
  readonly debug: boolean;
  readonly platform: NodeJS.Platform;
  closing: boolean;
  stopAttempt: Promise<StopOutcome> | undefined;
}

class Radare2ProcessExitError extends Error {
  constructor(
    readonly partialOutput: string,
    readonly outputInvalidUtf8 = false,
    message = "The owned Radare2 process exited.",
    readonly outputTruncated = false,
  ) {
    super(message);
  }
}

class Radare2FrameTimeoutError extends Error {
  constructor() {
    super("Timed out waiting for the next Radare2 NUL frame.");
  }
}

class Radare2CommandTimeoutError extends AnalysisTimeoutError {
  constructor(
    operation: string,
    readonly partialOutput: string,
    timeoutMs: number,
    deadline: DebuggerAdmissionLimit,
    readonly outputInvalidUtf8 = false,
    readonly outputTruncated = false,
  ) {
    super(operation, timeoutMs, {
      ...configurableDeadlineGuidance("The Radare2 command", deadline),
      capturedOutput: {
        stdout: partialOutput,
        stderr: "",
        truncated: outputTruncated,
        ...(outputInvalidUtf8 ? { stdoutInvalidUtf8: true } : {}),
      },
    });
  }
}

interface Radare2SessionManagerOptions {
  readonly debug?: boolean;
  readonly frameTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly stopProcess?: (session: Radare2Session) => Promise<StopOutcome>;
  readonly spawnProcess?: typeof spawnOwnedProviderProcess;
  readonly platform?: NodeJS.Platform;
  readonly resolveExecutable?: typeof resolveProviderExecutable;
  readonly resolveExecutableBounded?: typeof resolveWindowsProviderExecutableBounded;
  readonly versionCheck?: (
    executable: string,
    signal?: AbortSignal,
  ) => Promise<Result<null, AnalysisError>>;
}

export class Radare2SessionManager {
  readonly #sessions = new Map<string, Radare2Session>();
  readonly #pendingStagedDirectories = new Set<string>();
  readonly #unsettledCopies = new Map<string, Promise<unknown>>();
  readonly #startupCleanup = new ArtifactResourceScope();
  readonly #activeRetirements = new Set<Promise<StopOutcome>>();
  readonly #retiring = new Map<string, Promise<StopOutcome>>();
  readonly #closedStagedDirectories = new Map<string, string[]>();
  #activeStarts = 0;
  #sessionReservations = 0;
  #closingAll = false;
  readonly #startDrainWaiters: Array<() => void> = [];
  readonly #startSignals = new Set<AbortController>();
  readonly #environment: Readonly<NodeJS.ProcessEnv>;
  readonly #commandName: string;
  readonly #resolveExecutable: typeof resolveProviderExecutable;
  readonly #resolveExecutableBounded: typeof resolveWindowsProviderExecutableBounded;
  readonly #resolveExecutableInjected: boolean;
  #resolvedCommand: Result<string, ProviderExecutableLookupFailure> | undefined;
  #command: Result<string, ProviderExecutableLookupFailure>;
  readonly #launchCommandDeadline: DebuggerAdmissionLimit;
  readonly #commandDeadlineTestOverride: number | undefined;
  readonly #startupTimeoutMs: number;
  readonly #spawnProcess: typeof spawnOwnedProviderProcess;
  readonly #stopProcess: (session: Radare2Session) => Promise<StopOutcome>;
  readonly #debug: boolean;
  readonly #commandOperation: "radare2_command" | "radare2_debug_command";
  readonly #closeOperation:
    | "close_radare2_session"
    | "close_radare2_debug_session";
  readonly #platform: NodeJS.Platform;
  readonly #versionCheck:
    | ((
        executable: string,
        signal?: AbortSignal,
      ) => Promise<Result<null, AnalysisError>>)
    | undefined;

  constructor(
    environment: Readonly<NodeJS.ProcessEnv> = process.env,
    options: Radare2SessionManagerOptions = {},
  ) {
    this.#environment = { ...environment };
    this.#commandName = environment[R2_COMMAND_SETTING] ?? "radare2";
    this.#resolveExecutable =
      options.resolveExecutable ?? resolveProviderExecutable;
    this.#resolveExecutableBounded =
      options.resolveExecutableBounded ??
      resolveWindowsProviderExecutableBounded;
    this.#resolveExecutableInjected = options.resolveExecutable !== undefined;
    this.#platform = options.platform ?? HOST_PLATFORM.platform;
    this.#command = ok(this.#commandName);
    const parsedDeadline = parseDebuggerCommandDeadline(this.#environment);
    const launchCommandDeadline = parsedDeadline.ok
      ? parsedDeadline.value
      : DEFAULT_DEBUGGER_COMMAND_DEADLINE;
    this.#commandDeadlineTestOverride = options.frameTimeoutMs;
    this.#launchCommandDeadline =
      options.frameTimeoutMs === undefined
        ? launchCommandDeadline
        : {
            ...launchCommandDeadline,
            value: options.frameTimeoutMs,
            source: "default" as const,
          };
    this.#startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
    this.#spawnProcess = options.spawnProcess ?? spawnOwnedProviderProcess;
    this.#stopProcess = options.stopProcess ?? defaultStopSession;
    this.#debug = options.debug === true;
    this.#commandOperation = this.#debug
      ? "radare2_debug_command"
      : "radare2_command";
    this.#closeOperation = this.#debug
      ? "close_radare2_debug_session"
      : "close_radare2_session";
    this.#versionCheck = options.versionCheck;
  }

  get executable(): Result<string, ProviderExecutableLookupFailure> {
    return this.#command;
  }

  get #commandDeadline(): DebuggerAdmissionLimit {
    const override =
      currentAnalysisOperationSnapshot()?.overrides[
        "debugger.command_deadline_ms"
      ];
    if (override !== undefined)
      return {
        ...this.#launchCommandDeadline,
        value: override,
        source: "runtime",
      };
    if (this.#commandDeadlineTestOverride !== undefined)
      return this.#launchCommandDeadline;
    const parsed = parseDebuggerCommandDeadline(this.#environment);
    if (!parsed.ok) throw parsed.error;
    return parsed.value;
  }

  async start(
    input: { readonly path: string; readonly expectedSha256?: string },
    signal?: AbortSignal,
  ): Promise<Result<{ readonly session_id: string }, AnalysisError>> {
    const startOperation = this.#debug
      ? "start_radare2_debug_session"
      : "start_radare2_session";
    if (this.#closingAll) return err(new AnalysisInputError(startOperation));
    const occupied = this.#sessions.size + this.#sessionReservations;
    if (occupied >= MAX_SESSIONS)
      return err(
        occupiedHostCapacityConstraint(
          startOperation,
          "Radare2 session capacity reached.",
          { max_sessions: MAX_SESSIONS, active_or_reserved_sessions: occupied },
          {
            remediationAction: this.#debug
              ? "Close a Radare2 debug session before starting another; a stopped session that radare2_debug_session_status reports still holds its slot until close_radare2_debug_session releases it."
              : "Close a Radare2 session before starting another; a stopped session that radare2_session_status reports still holds its slot until close_radare2_session releases it.",
          },
        ),
      );
    this.#activeStarts += 1;
    this.#sessionReservations += 1;
    let reserved = true;
    const releaseReservation = () => {
      if (!reserved) return;
      reserved = false;
      this.#sessionReservations -= 1;
    };
    try {
      return await this.#start(input, signal, releaseReservation);
    } finally {
      releaseReservation();
      this.#activeStarts -= 1;
      if (this.#activeStarts === 0)
        for (const resolve of this.#startDrainWaiters.splice(0)) resolve();
    }
  }

  async #start(
    input: { readonly path: string; readonly expectedSha256?: string },
    signal: AbortSignal | undefined,
    releaseReservation: () => void,
  ): Promise<Result<{ readonly session_id: string }, AnalysisError>> {
    const startOperation = this.#debug
      ? "start_radare2_debug_session"
      : "start_radare2_session";
    if (signal?.aborted) return err(cancelledBy(startOperation, signal));
    if (input.path.length === 0)
      return err(new AnalysisInputError(startOperation));
    if (this.#resolvedCommand === undefined) {
      this.#resolvedCommand =
        !this.#resolveExecutableInjected && this.#platform === "win32"
          ? await this.#resolveExecutableBounded(
              this.#commandName,
              this.#environment,
            )
          : this.#resolveExecutable(
              this.#commandName,
              this.#environment,
              this.#platform,
            );
    }
    this.#command = this.#resolvedCommand;
    if (!this.#command.ok)
      return err(
        radare2LookupFailure(
          startOperation,
          this.#commandName,
          this.#command.error,
        ),
      );
    if (this.#debug && !["linux", "darwin", "win32"].includes(this.#platform))
      return err(
        new AnalysisCapabilityUnavailableError(
          startOperation,
          startOperation,
          `radare2 debug sessions are verified on Linux, macOS and Windows; the ${this.#platform} platform is not supported yet.`,
          {
            retry: "never",
            remediationAction:
              "Run REA on Linux, macOS or Windows; other hosts are not verified for target execution.",
          },
        ),
      );
    const owned = new AbortController();
    this.#startSignals.add(owned);
    const onCallerAbort = (): void => owned.abort(signal?.reason);
    signal?.addEventListener("abort", onCallerAbort, { once: true });
    let session: Radare2Session | undefined;
    let targetCopy:
      | { readonly directory: string; readonly path: string }
      | undefined;
    try {
      if (this.#versionCheck !== undefined) {
        const checked = await this.#versionCheck(
          this.#command.value,
          owned.signal,
        );
        if (owned.signal.aborted && this.#closingAll)
          return err(new AnalysisInputError(startOperation));
        if (signal?.aborted || owned.signal.aborted)
          return err(cancelledBy(startOperation, signal ?? owned.signal));
        if (!checked.ok) return checked;
        if (this.#closingAll)
          return err(new AnalysisInputError(startOperation));
      }
      if (input.expectedSha256 !== undefined) {
        let currentDigest: string;
        try {
          currentDigest = await sha256File(input.path, owned.signal);
        } catch (cause) {
          if (owned.signal.aborted && this.#closingAll)
            return err(new AnalysisInputError(startOperation));
          if (signal?.aborted || owned.signal.aborted)
            return err(cancelledBy(startOperation, signal ?? owned.signal));
          return err(
            new AnalysisOutputError(
              startOperation,
              `The target could not be re-read for digest verification at ${input.path}: ${errorMessage(cause)}.`,
            ),
          );
        }
        if (currentDigest !== input.expectedSha256)
          return err(
            new AnalysisOutputError(
              startOperation,
              `The target file changed after admission: ${input.path} no longer matches the admitted SHA-256. Re-admit the artifact before analyzing it.`,
            ),
          );
        const stagedCopy = await this.#stageTargetCopy(
          startOperation,
          input.path,
          input.expectedSha256,
          owned.signal,
        );
        if (!stagedCopy.ok) return stagedCopy;
        targetCopy = stagedCopy.value;
      }
      const id = randomUUID();
      const resolvedPath = absoluteCallerPath(targetCopy?.path ?? input.path);
      let debugProfile:
        | { readonly directory: string; readonly path: string }
        | undefined;
      if (this.#debug && this.#platform !== "win32") {
        const stagedProfile = await this.#stageDebugProfile(startOperation);
        if (!stagedProfile.ok) {
          await this.#discardStagedDirectory(targetCopy?.directory);
          return stagedProfile;
        }
        debugProfile = stagedProfile.value;
      }
      let launched: SpawnedOwnedProviderProcess;
      try {
        launched = await this.#spawnProcess({
          command: this.#command.value,
          arguments: [
            "-N",
            "-q",
            "-e",
            "scr.color=0",
            "-e",
            "scr.utf8=0",
            ...(this.#debug
              ? [
                  "-e",
                  "dbg.exitkills=true",
                  ...(debugProfile === undefined
                    ? []
                    : ["-r", debugProfile.path]),
                  "-d",
                ]
              : []),
            "-0",
            resolvedPath,
          ],
          expectedCommand: null,
          hostEnvironment: this.#environment,
          runId: id,
          stdin: "pipe",
          signal: owned.signal,
        });
      } catch (cause) {
        for (const directory of [
          debugProfile?.directory,
          targetCopy?.directory,
        ]) {
          if (directory === undefined) continue;
          await rm(directory, { recursive: true, force: true }).catch(() => {
            this.#pendingStagedDirectories.add(directory);
          });
        }
        if (owned.signal.aborted && this.#closingAll)
          return err(new AnalysisInputError(startOperation));
        if (signal?.aborted) return err(cancelledBy(startOperation, signal));
        const primary =
          cause instanceof AnalysisErrorClass
            ? cause
            : new AnalysisCapabilityUnavailableError(
                "radare2",
                startOperation,
                cause instanceof Error
                  ? cause.message
                  : "Unable to start Radare2",
                { cause },
              );
        return err(
          retainProcessInspectionCleanup(
            cause,
            primary,
            this.#startupCleanup,
            startOperation,
          ),
        );
      }
      const currentSession: Radare2Session = {
        id,
        launched,
        callerSelectedPath: input.path,
        resolvedPath,
        ...(debugProfile === undefined
          ? {}
          : { debugProfileDirectory: debugProfile.directory }),
        ...(targetCopy === undefined
          ? {}
          : { stagedTargetDirectory: targetCopy.directory }),
        debug: this.#debug,
        platform: this.#platform,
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
        historyTruncated: false,
        queuedFrameBytes: 0,
        frameChunks: [],
        bufferedFrameBytes: 0,
        ready: false,
        exited: false,
        commandTail: Promise.resolve(),
        protocolError: undefined,
        commandCaptureActive: false,
        discardingOversizedFrame: false,
        cleanupFailures: new Set(),
        cleanupRelease: undefined,
        pendingCommandCount: 0,
        invalidUtf8Observed: false,
        recentStderr: Buffer.alloc(0),
        recentStderrTruncated: false,
        closing: false,
        stopAttempt: undefined,
      };
      session = currentSession;
      this.#sessions.set(id, currentSession);
      releaseReservation();
      launched.process.stdout?.on("data", (chunk: Buffer | string) =>
        this.#receive(currentSession, Buffer.from(chunk)),
      );
      launched.process.stderr?.on("data", (chunk: Buffer | string) =>
        this.#appendRecentStderr(currentSession, Buffer.from(chunk)),
      );
      launched.process.stdin?.on("error", (cause: Error) =>
        this.#failProtocol(
          currentSession,
          `Radare2 stdin stream failed: ${cause.message}`,
        ),
      );
      launched.process.stdin?.once("close", () => {
        if (
          !currentSession.exited &&
          currentSession.protocolError === undefined
        )
          this.#failProtocol(
            currentSession,
            "Radare2 stdin stream closed unexpectedly.",
          );
      });
      launched.process.once("exit", () => {
        currentSession.exited = true;
      });
      launched.process.once("close", () => {
        const capture = capturePartialBytes(
          Buffer.concat(
            currentSession.frameChunks,
            currentSession.bufferedFrameBytes,
          ),
        );
        for (const waiter of currentSession.frameWaiters)
          waiter.reject(
            new Radare2ProcessExitError(
              capture.text,
              capture.invalidUtf8,
              undefined,
              capture.truncated,
            ),
          );
        currentSession.frameWaiters.length = 0;
      });
      const startupFrame = await waitForFrame(
        this.#commandOperation,
        currentSession,
        this.#startupTimeoutMs,
        owned.signal,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (startupFrame.text.length > 0)
        throw new Error(
          "Radare2 printed output before its startup marker; the currentSession is not ready.",
        );
      if (signal?.aborted) throw cancelledBy(startOperation, signal);
      if (currentSession.exited)
        throw new Radare2ProcessExitError(
          "",
          false,
          "Radare2 exited during startup.",
        );
      if (currentSession.protocolError !== undefined)
        throw new Error(currentSession.protocolError);
      if (this.#closingAll)
        throw new Error("Radare2 currentSession manager is shutting down.");
      if (currentSession.frames.size > 0)
        throw new Error(
          "Radare2 sent another frame before startup completed; the currentSession is not ready.",
        );
      if (currentSession.bufferedFrameBytes > 0)
        throw new Error(
          "Radare2 sent unsolicited partial output before startup completed; the currentSession is not ready.",
        );
      currentSession.ready = true;
      return ok({ session_id: id });
    } catch (cause) {
      if (session === undefined) {
        if (owned.signal.aborted && this.#closingAll)
          return err(new AnalysisInputError(startOperation));
        if (signal?.aborted || owned.signal.aborted)
          return err(cancelledBy(startOperation, signal ?? owned.signal));
        const cancellation =
          cause instanceof AnalysisCancelledError ? cause : undefined;
        if (cancellation !== undefined)
          return err(cancelledBy(startOperation, cancellation));
        return err(
          new AnalysisCapabilityUnavailableError(
            "radare2",
            startOperation,
            cause instanceof Error
              ? cause.message
              : "Radare2 did not reach its startup marker.",
            { cause },
          ),
        );
      }
      const stopped = await this.#stopAndRetire(session);
      const capturedOutput = this.#startupCapturedOutput(session);
      if (stopped.status === "incomplete")
        return err(
          this.#retainCleanupFailure(session, startOperation, stopped.reason, {
            cause,
            capturedOutput,
          }),
        );
      if (owned.signal.aborted && this.#closingAll)
        return err(new AnalysisInputError(startOperation));
      const cancellation =
        signal?.aborted === true
          ? signal
          : cause instanceof AnalysisCancelledError
            ? cause
            : undefined;
      if (cancellation !== undefined)
        return err(
          cancelledBy(startOperation, cancellation, {
            capturedOutput,
          }),
        );
      if (session.protocolError !== undefined)
        return err(
          new AnalysisCapabilityUnavailableError(
            "radare2",
            startOperation,
            session.protocolError,
            { cause, capturedOutput },
          ),
        );
      if (cause instanceof Radare2ProcessExitError)
        return err(
          new AnalysisCapabilityUnavailableError(
            "radare2",
            startOperation,
            cause.message,
            {
              cause,
              capturedOutput,
              ...(this.#platform === "darwin"
                ? {
                    remediationAction:
                      "On macOS, radare2 must be signed by a development identity with the com.apple.security.get-task-allow and com.apple.security.cs.debugger entitlements before debug sessions work (see radare2's doc/macos.md). Sign the binary REA_R2_COMMAND selects, or point REA_R2_COMMAND at a signed copy.",
                  }
                : {}),
            },
          ),
        );
      if (cause instanceof Radare2FrameTimeoutError)
        return err(
          new AnalysisTimeoutError(startOperation, this.#startupTimeoutMs, {
            cause,
            capturedOutput,
          }),
        );
      return err(
        new AnalysisCapabilityUnavailableError(
          "radare2",
          startOperation,
          cause instanceof Error
            ? cause.message
            : "Radare2 did not reach its startup marker.",
          { cause, capturedOutput },
        ),
      );
    } finally {
      this.#startSignals.delete(owned);
      signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  async execute(
    sessionId: string,
    command: string,
    signal?: AbortSignal,
    options: {
      readonly commandTimeoutMs?: number;
      readonly operation?: string;
    } = {},
  ): Promise<
    Result<
      { readonly result: Radare2CommandResult; readonly evidence: Evidence },
      AnalysisError
    >
  > {
    const operation = options.operation ?? this.#commandOperation;
    const session = this.#sessions.get(sessionId);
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
    const request = `${JSON.stringify({ cmd: command })}\n`;
    if (Buffer.byteLength(request, "utf8") > MAX_REQUEST_LINE_BYTES)
      return err(radare2RequestTooLarge(operation, request));
    if (signal?.aborted) return err(cancelledBy(operation, signal));
    if (session.pendingCommandCount >= MAX_PENDING_COMMANDS)
      return err(
        occupiedHostCapacityConstraint(
          operation,
          "Radare2 command queue capacity reached.",
          {
            max_pending_commands: MAX_PENDING_COMMANDS,
            active_or_queued_commands: session.pendingCommandCount,
          },
          {
            remediationAction:
              "Wait for a Radare2 command on this session to finish, then retry.",
          },
        ),
      );
    let acceptedDeadline: DebuggerAdmissionLimit;
    if (options.commandTimeoutMs !== undefined) {
      acceptedDeadline = {
        ...this.#launchCommandDeadline,
        value: options.commandTimeoutMs,
        source: "request",
      };
    } else {
      const accepted = readRuntimeSetting(() => this.#commandDeadline);
      if (!accepted.ok) return accepted;
      acceptedDeadline = accepted.value;
    }
    const admittedAt = performance.now();
    const remainingMs = (): number =>
      acceptedDeadline.value - (performance.now() - admittedAt);
    const queueDeadlineError = (): Radare2CommandTimeoutError =>
      new Radare2CommandTimeoutError(
        operation,
        "",
        acceptedDeadline.value,
        acceptedDeadline,
        false,
        false,
      );
    const replyDeadlineError = (): Radare2CommandTimeoutError => {
      const capture = captureBufferedFrame(session);
      return new Radare2CommandTimeoutError(
        operation,
        capture.text,
        acceptedDeadline.value,
        acceptedDeadline,
        capture.invalidUtf8,
        capture.truncated,
      );
    };
    let queueTimer: ReturnType<typeof setTimeout> | undefined;
    let release!: () => void;
    session.pendingCommandCount += 1;
    let commandSent = false;
    let acquired = false;
    const previous = session.commandTail;
    session.commandTail = new Promise<void>((resolve) => {
      release = () => {
        void previous.catch(() => undefined).then(() => resolve());
      };
    });
    try {
      if (remainingMs() <= 0) throw queueDeadlineError();
      await Promise.race([
        waitForTurn(operation, previous, signal),
        new Promise<never>((_, reject) => {
          queueTimer = setTimeout(() => {
            queueTimer = undefined;
            reject(queueDeadlineError());
          }, remainingMs());
        }),
      ]);
      acquired = true;
      if (queueTimer !== undefined) {
        clearTimeout(queueTimer);
        queueTimer = undefined;
      }
      if (remainingMs() <= 0) throw queueDeadlineError();
      if (signal?.aborted) return err(cancelledBy(operation, signal));
      if (
        !session.ready ||
        session.exited ||
        session.closing ||
        this.#closingAll ||
        session.protocolError !== undefined
      )
        return err(new AnalysisInputError(operation));
      if (session.frames.size > 0) {
        const message =
          "Unsolicited Radare2 frames arrived before a command; command output can no longer be safely correlated.";
        this.#failProtocol(session, message);
        return err(
          await this.#errorAfterProtocolFailure(
            operation,
            session,
            undefined,
            signal,
          ),
        );
      }
      if (session.bufferedFrameBytes > 0) {
        const message =
          "Unsolicited Radare2 bytes arrived before a command; command output can no longer be safely correlated.";
        this.#failProtocol(session, message);
        return err(
          await this.#errorAfterProtocolFailure(
            operation,
            session,
            undefined,
            signal,
          ),
        );
      }
      commandSent = true;
      const stdin = session.launched.process.stdin;
      if (
        stdin === null ||
        stdin === undefined ||
        stdin.destroyed ||
        !stdin.writable
      ) {
        this.#failProtocol(session, "Radare2 stdin stream is closed.");
      } else {
        try {
          stdin.write(request, "utf8", (cause?: Error | null) => {
            if (cause)
              this.#failProtocol(
                session,
                `Radare2 stdin write failed: ${cause.message}`,
              );
          });
        } catch (cause) {
          this.#failProtocol(
            session,
            `Radare2 stdin write failed: ${cause instanceof Error ? cause.message : "unknown error"}`,
          );
        }
      }
      if (session.protocolError !== undefined)
        throw new Error(session.protocolError);
      session.commandCaptureActive = true;
      const replyRemainingMs = remainingMs();
      if (replyRemainingMs <= 0) throw replyDeadlineError();
      const reply = await waitForFrame(
        operation,
        session,
        replyRemainingMs,
        signal,
        replyDeadlineError,
      );
      if (signal?.aborted) throw cancelledBy(operation, signal);
      if (remainingMs() <= 0) {
        throw new Radare2CommandTimeoutError(
          operation,
          reply.text,
          acceptedDeadline.value,
          acceptedDeadline,
          reply.invalidUtf8,
          reply.truncated,
        );
      }
      if (
        !reply.truncated &&
        (session.frames.size > 0 || session.bufferedFrameBytes > 0)
      ) {
        const message =
          "A single reply carried additional output; command output can no longer be correlated safely.";
        this.#failProtocol(session, message);
        return err(
          await this.#errorAfterProtocolFailure(
            operation,
            session,
            undefined,
            signal,
          ),
        );
      }
      let cleanupFailure: string | undefined;
      let directoryFailure: AnalysisError | undefined;
      let parsedReply: R2Pipe2Reply | undefined;
      let outputTruncated = false;
      let cancellationDuringCleanup: AbortSignal | undefined;
      if (reply.truncated) {
        const stopped = await this.#stopAndRetire(session);
        if (stopped.status === "incomplete") cleanupFailure = stopped.reason;
        else
          directoryFailure =
            stopped.status === "verified-cleanup"
              ? stopped.directoryFailure
              : undefined;
        if (signal?.aborted === true) cancellationDuringCleanup = signal;
        outputTruncated = true;
      } else {
        if (session.protocolError !== undefined)
          return err(
            await this.#errorAfterProtocolFailure(
              operation,
              session,
              undefined,
              signal,
            ),
          );
        parsedReply = parseR2Pipe2Reply(reply.text);
        if (parsedReply === undefined) {
          session.protocolError =
            "Radare2 returned a frame that is not a r2pipe2 JSON reply; the session accepts no commands because the protocol no longer holds.";
          const cause = new Error(session.protocolError);
          const captured = capturePartialText(reply.text);
          const stopped = await this.#stopAndRetire(session);
          const partialEvidence = this.#commandEvidence(
            session,
            operation,
            command,
            {
              command,
              output: captured.text,
              output_truncated: captured.truncated,
              completion_status: "unknown",
              command_error: false,
              command_code: null,
              command_logs: [],
              ...(captured.invalidUtf8 || reply.invalidUtf8
                ? { output_invalid_utf8: true as const }
                : {}),
            },
            [
              "The reply frame was not valid r2pipe2 JSON; retained frame text is partial and command completion is unknown.",
              sessionStopNote(stopped, "the protocol no longer holds"),
              "The command is unrestricted and may access local files, the shell, network, or mutate files.",
            ],
          );
          if (stopped.status === "incomplete")
            return err(
              this.#retainCleanupFailure(session, operation, stopped.reason, {
                cause,
                partialObservation: partialEvidence,
              }),
            );
          return err(
            this.#cancelledAfterStop(
              operation,
              signal,
              new AnalysisCapabilityUnavailableError(
                "radare2",
                operation,
                session.protocolError,
                { cause, partialObservation: partialEvidence },
              ),
            ),
          );
        }
      }
      const result: Radare2CommandResult = {
        command,
        output: parsedReply === undefined ? reply.text : parsedReply.res,
        output_truncated: outputTruncated,
        completion_status: outputTruncated ? "unknown" : "complete",
        command_error: parsedReply === undefined ? false : parsedReply.error,
        command_code: parsedReply === undefined ? null : parsedReply.code,
        command_logs: parsedReply === undefined ? [] : parsedReply.logs,
        ...(reply.invalidUtf8 ? { output_invalid_utf8: true as const } : {}),
        ...projectRadare2DeliveryViews(
          command,
          parsedReply === undefined ? reply.text : parsedReply.res,
        ),
      };
      const evidence = this.#commandEvidence(
        session,
        operation,
        command,
        result,
        [
          "Radare2 command output is the `res` field of one r2pipe2 JSON reply, empty when the reply failed before producing output; radare2 reports many command failures with error:false and the reason in `logs`, which is preserved in command_logs.",
          ...(outputTruncated
            ? [
                `The Radare2 command exceeded the output or frame limit. Retained output is partial and command completion is unknown.${cleanupFailure === undefined ? " The owned Radare2 session was stopped." : ` The owned Radare2 session remains retained because cleanup could not be verified: ${cleanupFailure}`}`,
              ]
            : []),
          "The command is unrestricted and may access local files, the shell, network, or mutate files.",
        ],
      );
      if (cleanupFailure !== undefined)
        return err(
          this.#retainCleanupFailure(session, operation, cleanupFailure, {
            partialObservation: evidence,
          }),
        );
      if (cancellationDuringCleanup !== undefined)
        return err(
          directoryFailure === undefined
            ? cancelledBy(operation, cancellationDuringCleanup, {
                partialObservation: evidence,
              })
            : analysisErrorWithCleanupDependencies(
                cancelledBy(operation, cancellationDuringCleanup, {
                  partialObservation: evidence,
                }),
                directoryFailure,
                operation,
              ),
        );
      if (directoryFailure !== undefined)
        return err(
          analysisErrorWithCleanupDependencies(
            new AnalysisOutputError(
              operation,
              "The Radare2 command exceeded the output or frame limit; the owned session was stopped but its staged directory stays tracked for cleanup retries.",
              { partialObservation: evidence },
            ),
            directoryFailure,
            operation,
          ),
        );
      return ok({ result, evidence });
    } catch (cause) {
      const cancellation =
        signal?.aborted === true
          ? signal
          : cause instanceof AnalysisCancelledError
            ? cause
            : undefined;
      if (cancellation !== undefined) {
        if (!commandSent) return err(cancelledBy(operation, cancellation));
        session.protocolError =
          "A Radare2 command was cancelled; the session accepts no commands because command output can no longer be correlated safely.";
        const stopped = await this.#stopAndRetire(session);
        if (stopped.status === "incomplete")
          return err(
            this.#retainCleanupFailure(session, operation, stopped.reason, {
              cause: cancelledBy(operation, cancellation),
            }),
          );
        return err(
          this.#cancelledAfterStop(
            operation,
            signal,
            cancelledBy(operation, cancellation),
            stopped.directoryFailure,
          ),
        );
      }
      if (cause instanceof Radare2CommandTimeoutError) {
        if (!commandSent)
          return err(
            this.#cancelledAfterStop(
              operation,
              signal,
              new AnalysisTimeoutError(operation, acceptedDeadline.value, {
                cause,
                ...configurableDeadlineGuidance(
                  "The Radare2 command",
                  acceptedDeadline,
                ),
              }),
            ),
          );
        session.protocolError =
          "A Radare2 command timed out; the session accepts no commands because command output can no longer be correlated safely.";
        const stopped = await this.#stopAndRetire(session);
        const partialEvidence = this.#commandEvidence(
          session,
          operation,
          command,
          {
            command,
            output: cause.capturedOutput?.stdout ?? "",
            output_truncated: cause.outputTruncated,
            completion_status: "unknown",
            command_error: false,
            command_code: null,
            command_logs: [],
            ...(cause.outputInvalidUtf8
              ? { output_invalid_utf8: true as const }
              : {}),
          },
          [
            "The Radare2 command timed out; collected frame output is partial and command completion is unknown.",
            sessionStopNote(
              stopped,
              "command output can no longer be correlated safely",
            ),
            "The command is unrestricted and may access local files, the shell, network, or mutate files.",
          ],
        );
        if (stopped.status === "incomplete")
          return err(
            this.#retainCleanupFailure(session, operation, stopped.reason, {
              cause,
              partialObservation: partialEvidence,
            }),
          );
        return err(
          this.#cancelledAfterStop(
            operation,
            signal,
            new AnalysisTimeoutError(operation, acceptedDeadline.value, {
              cause,
              partialObservation: partialEvidence,
              ...configurableDeadlineGuidance(
                "The Radare2 command",
                acceptedDeadline,
              ),
            }),
            stopped.directoryFailure,
          ),
        );
      }
      if (cause instanceof Radare2ProcessExitError) {
        const partialEvidence =
          cause.partialOutput.length === 0
            ? undefined
            : this.#commandEvidence(
                session,
                operation,
                command,
                {
                  command,
                  output: cause.partialOutput,
                  output_truncated: cause.outputTruncated,
                  completion_status: "unknown",
                  command_error: false,
                  command_code: null,
                  command_logs: [],
                  ...(cause.outputInvalidUtf8
                    ? { output_invalid_utf8: true as const }
                    : {}),
                },
                [
                  "The owned Radare2 process exited before the r2pipe2 reply arrived; retained frame output is partial and command completion is unknown.",
                  "The command is unrestricted and may access local files, the shell, network, or mutate files.",
                ],
              );
        const stopped = await this.#stopAndRetire(session);
        if (stopped.status === "incomplete")
          return err(
            this.#retainCleanupFailure(session, operation, stopped.reason, {
              cause,
              ...(partialEvidence === undefined
                ? {}
                : { partialObservation: partialEvidence }),
            }),
          );
        return err(
          this.#cancelledAfterStop(
            operation,
            signal,
            new AnalysisCapabilityUnavailableError(
              "radare2",
              operation,
              "The owned Radare2 process exited before the command completed.",
              {
                cause,
                ...(cause.partialOutput.length === 0
                  ? {}
                  : {
                      capturedOutput: {
                        stdout: cause.partialOutput,
                        stderr: "",
                        truncated: cause.outputTruncated,
                        ...(cause.outputInvalidUtf8
                          ? { stdoutInvalidUtf8: true }
                          : {}),
                      },
                    }),
                ...(partialEvidence === undefined
                  ? {}
                  : { partialObservation: partialEvidence }),
              },
            ),
            stopped.directoryFailure,
          ),
        );
      }
      return err(
        await this.#errorAfterProtocolFailure(
          operation,
          session,
          cause,
          signal,
        ),
      );
    } finally {
      if (acquired) session.commandCaptureActive = false;
      if (acquired) {
        session.pendingCommandCount -= 1;
        release();
      } else {
        void previous.then(() => {
          session.pendingCommandCount -= 1;
          release();
        });
      }
      if (queueTimer !== undefined) clearTimeout(queueTimer);
    }
  }

  status(sessionId: string):
    | {
        readonly session_id: string;
        readonly state: "ready" | "closed";
        readonly caller_selected_path: string;
        readonly resolved_path: string;
        readonly recent_output: readonly string[];
        readonly recent_stderr: string;
        readonly output_invalid_utf8: boolean;
        readonly protocol_error: string | null;
      }
    | undefined {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return undefined;
    return {
      session_id: session.id,
      state:
        session.ready &&
        !session.exited &&
        !session.closing &&
        !this.#closingAll &&
        session.protocolError === undefined &&
        (session.commandCaptureActive ||
          (session.frames.size === 0 && session.bufferedFrameBytes === 0))
          ? "ready"
          : "closed",
      caller_selected_path: session.callerSelectedPath,
      resolved_path: session.resolvedPath,
      recent_output: [...session.history],
      recent_stderr: recentStderrText(session),
      output_invalid_utf8: session.invalidUtf8Observed,
      protocol_error: session.protocolError ?? null,
    };
  }

  async close(
    sessionId: string,
  ): Promise<Result<{ readonly closed: true }, AnalysisError>> {
    if (this.#closingAll)
      return err(new AnalysisInputError(this.#closeOperation));
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      const retiring = this.#retiring.get(sessionId);
      if (retiring !== undefined) await retiring.catch(() => undefined);
      return await this.#retryClosedStagedDirectories(sessionId);
    }
    session.closing = true;
    const stopped = await this.#stopAndRetire(session);
    if (stopped.status === "incomplete")
      return err(
        this.#retainCleanupFailure(
          session,
          this.#closeOperation,
          stopped.reason,
        ),
      );
    const failedDirectory = [
      session.debugProfileDirectory,
      session.stagedTargetDirectory,
    ].find(
      (directory) =>
        directory !== undefined &&
        this.#pendingStagedDirectories.has(directory),
    );
    if (failedDirectory !== undefined) {
      return err(
        this.#stagedDirectoryCleanupFailure(sessionId, [failedDirectory]),
      );
    }
    return ok({ closed: true as const });
  }

  async #retryClosedStagedDirectories(
    sessionId: string,
  ): Promise<Result<{ readonly closed: true }, AnalysisError>> {
    const directories = this.#closedStagedDirectories.get(sessionId);
    if (directories === undefined)
      return err(new AnalysisInputError(this.#closeOperation));
    const failures: string[] = [];
    for (const directory of directories) {
      try {
        await rm(directory, { recursive: true, force: true });
        this.#pendingStagedDirectories.delete(directory);
      } catch {
        failures.push(directory);
      }
    }
    if (failures.length > 0) {
      this.#closedStagedDirectories.set(sessionId, failures);
      return err(this.#stagedDirectoryCleanupFailure(sessionId, failures));
    }
    this.#closedStagedDirectories.delete(sessionId);
    return ok({ closed: true as const });
  }

  #stagedDirectoryCleanupFailure(
    sessionId: string,
    directories: readonly string[],
  ): AnalysisError {
    const pendingStagedDirectories = this.#pendingStagedDirectories;
    return new AnalysisOutputError(
      this.#closeOperation,
      "A staged Radare2 session directory could not be removed after the verified stop; the engine is stopped and the directory stays tracked for cleanup retries.",
      {
        cleanup: {
          reason: "The staged directory stays tracked for cleanup retries.",
          resources: [sessionId, ...directories],
        },
      },
    ).bindCleanupReleaseClaim({
      get cleanupReleased(): boolean {
        return directories.every(
          (directory) => !pendingStagedDirectories.has(directory),
        );
      },
    });
  }

  async retryCleanupFailures(): Promise<Result<null, AnalysisError>> {
    let failure: AnalysisError | undefined;
    for (const session of this.#sessions.values()) {
      if (session.cleanupFailures.size === 0) continue;
      const stopped = await this.#stopAndRetire(session);
      if (stopped.status === "incomplete")
        failure ??=
          [...session.cleanupFailures].at(-1) ??
          this.#retainCleanupFailure(
            session,
            this.#closeOperation,
            stopped.reason,
          );
    }
    await Promise.allSettled(this.#activeRetirements);
    for (const session of this.#sessions.values()) {
      if (session.cleanupFailures.size === 0) continue;
      failure ??= [...session.cleanupFailures].at(-1);
    }
    const stagedFailure = await this.#pruneStagedDirectories();
    if (stagedFailure !== undefined) failure ??= stagedFailure;
    if (this.#startupCleanup.hasPending) {
      try {
        await this.#startupCleanup.retryCleanup();
      } catch (cause) {
        failure ??=
          cause instanceof AnalysisErrorClass
            ? cause
            : new AnalysisOutputError(
                this.#closeOperation,
                `A process-ownership inspection cleanup from a failed start could not be released: ${errorMessage(cause)}`,
                { cause },
              );
      }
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
    const results = await Promise.allSettled(
      sessions.map(async (session) => ({
        session,
        stopped: await this.#stopAndRetire(session),
      })),
    );
    const failures: Error[] = [];
    for (const settled of results) {
      if (settled.status === "rejected") {
        failures.push(
          settled.reason instanceof Error
            ? settled.reason
            : new Error(String(settled.reason)),
        );
        continue;
      }
      const { session, stopped } = settled.value;
      if (stopped.status === "incomplete")
        failures.push(
          [...session.cleanupFailures][0] ??
            this.#retainCleanupFailure(
              session,
              this.#closeOperation,
              stopped.reason,
            ),
        );
      else if (stopped.directoryFailure !== undefined)
        failures.push(stopped.directoryFailure);
    }
    await Promise.allSettled(this.#activeRetirements);
    const stagedFailure = await this.#pruneStagedDirectories();
    if (stagedFailure !== undefined) failures.push(stagedFailure);
    if (this.#startupCleanup.hasPending) {
      try {
        await this.#startupCleanup.close();
      } catch (cause) {
        failures.push(
          cause instanceof Error
            ? cause
            : new Error(
                `A process-ownership inspection cleanup from a failed start could not be released: ${String(cause)}`,
              ),
        );
      }
    }
    if (failures.length > 0)
      throw new AggregateError(
        failures,
        "Owned Radare2 sessions could not be stopped.",
      );
  }

  #commandEvidence(
    session: Radare2Session,
    operation: string,
    command: string,
    result: Radare2CommandResult,
    limitations: readonly string[],
  ): Evidence {
    return createEvidence(
      unknownTarget("not-observed"),
      RADARE2_SESSION_PROVIDER_IDENTITY,
      {
        predicateType: "rea.reverse-engineering.command-observation",
        operation,
        parameters: {
          session_id: session.id,
          command,
          caller_selected_path: session.callerSelectedPath,
          resolved_path: session.resolvedPath,
        },
        result: {
          completion_status: result.completion_status,
          output_truncated: result.output_truncated,
          command_error: result.command_error,
        },
        rawResult: {
          command: result.command,
          output: result.output,
          output_truncated: result.output_truncated,
          ...(result.output_invalid_utf8 ? { output_invalid_utf8: true } : {}),
          completion_status: result.completion_status,
          command_error: result.command_error,
          command_code: result.command_code,
          ...(result.command_logs.length === 0
            ? {}
            : {
                command_logs: result.command_logs.map((log) => ({
                  ...log,
                })),
              }),
          ...(result.parsed === undefined ? {} : { parsed: result.parsed }),
          ...(result.summary === undefined ? {} : { summary: result.summary }),
        },
        limitations,
      },
    );
  }

  #appendRecentStderr(session: Radare2Session, chunk: Buffer): void {
    if (chunk.length === 0) return;
    const combined = Buffer.concat([session.recentStderr, chunk]);
    if (combined.length <= RECENT_STDERR_WINDOW_BYTES) {
      session.recentStderr = combined;
      return;
    }
    session.recentStderr = Buffer.from(
      combined.subarray(combined.length - RECENT_STDERR_WINDOW_BYTES),
    );
    session.recentStderrTruncated = true;
  }

  #receive(session: Radare2Session, chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const boundary = chunk.indexOf(0, offset);
      const end = boundary < 0 ? chunk.length : boundary;
      const nextOffset = boundary + 1;
      if (boundary >= 0 && nextOffset <= offset) {
        this.#failProtocol(
          session,
          "Radare2 frame parser failed to advance past a NUL delimiter.",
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
        const message =
          "Radare2 emitted an NUL frame exceeding the 16 MiB protocol limit.";
        if (!session.commandCaptureActive) {
          this.#failProtocol(session, message);
          return;
        }
        session.protocolError = message;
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
      if (piece.length > 0) {
        session.frameChunks.push(Buffer.from(piece));
        session.bufferedFrameBytes += piece.length;
      }
      if (boundary < 0) return;
      this.#deliverBufferedFrame(session, false);
      offset = nextOffset;
    }
  }

  #deliverBufferedFrame(session: Radare2Session, truncated: boolean): void {
    let frameBytes = Buffer.concat(
      session.frameChunks,
      session.bufferedFrameBytes,
    );
    session.frameChunks = [];
    session.bufferedFrameBytes = 0;
    if (truncated && frameBytes.length > 0 && !isUtf8(frameBytes)) {
      let lead = frameBytes.length - 1;
      while (
        lead >= 0 &&
        (frameBytes[lead]! & 0xc0) === 0x80 &&
        frameBytes.length - 1 - lead < 3
      )
        lead -= 1;
      if (lead >= 0) {
        const leadByte = frameBytes[lead]!;
        const isLead = leadByte >= 0xc2 && leadByte <= 0xf4;
        const expected =
          leadByte >= 0xf0
            ? 4
            : leadByte >= 0xe0
              ? 3
              : leadByte >= 0xc0
                ? 2
                : 0;
        const present = frameBytes.length - lead;
        if (
          isLead &&
          expected > 1 &&
          present < expected &&
          isUtf8(frameBytes.subarray(0, lead))
        )
          frameBytes = frameBytes.subarray(0, lead);
      }
    }
    const invalidUtf8 = !isUtf8(frameBytes);
    session.invalidUtf8Observed ||= invalidUtf8;
    this.#deliverFrame(
      session,
      { text: frameBytes.toString("utf8"), truncated, invalidUtf8 },
      frameBytes.length,
    );
  }

  #deliverFrame(
    session: Radare2Session,
    frame: Radare2Frame,
    frameBytes: number,
  ): void {
    const overRecentFrameLimit =
      frameBytes > MAX_RECENT_FRAME_BYTES || frame.truncated;
    const historyFrame = overRecentFrameLimit
      ? `${ellipsisExcerpt(frame.text, MAX_RECENT_FRAME_BYTES)}[recent frame truncated]`
      : frame.text;
    if (overRecentFrameLimit) session.historyTruncated = true;
    session.history.push(historyFrame);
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
      this.#failProtocol(
        session,
        "Radare2 produced unsolicited frames exceeding the bounded queue limit.",
      );
      return;
    }
    session.frames.push({ frame, queueChargeBytes });
    session.queuedFrameBytes += queueChargeBytes;
  }

  #failProtocol(session: Radare2Session, message: string): void {
    session.protocolError = message;
    session.frameChunks = [];
    session.bufferedFrameBytes = 0;
    for (const waiter of session.frameWaiters)
      waiter.reject(new Error(message));
    session.frameWaiters.length = 0;
    if (
      session.stopAttempt === undefined &&
      !session.closing &&
      !session.exited &&
      session.ready
    ) {
      void this.#stopAndRetire(session).then((stopped) => {
        if (stopped.status !== "incomplete") return;
        this.#retainCleanupFailure(
          session,
          this.#closeOperation,
          stopped.reason,
        );
      });
    }
  }

  async #stageDebugProfile(
    operation: string,
  ): Promise<
    Result<{ readonly directory: string; readonly path: string }, AnalysisError>
  > {
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), "rea-r2-runprofile-"));
      const path = join(directory, "run.rr2");
      await writeFile(path, debugRunProfile(), {
        mode: 0o600,
      });
      return ok({ directory, path });
    } catch (cause) {
      const staged = directory;
      if (staged !== undefined)
        await rm(staged, { recursive: true, force: true }).catch(() => {
          this.#pendingStagedDirectories.add(staged);
        });
      return err(
        new AnalysisOutputError(
          operation,
          `Unable to stage the debugger run profile: ${errorMessage(cause)}`,
        ),
      );
    }
  }

  async #stageTargetCopy(
    operation: string,
    sourcePath: string,
    expectedSha256: string,
    signal: AbortSignal,
  ): Promise<
    Result<{ readonly directory: string; readonly path: string }, AnalysisError>
  > {
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), "rea-r2-target-"));
      const stagedDirectory: string = directory;
      const path = join(directory, basename(sourcePath));
      let detach: () => void = () => undefined;
      let copyCause: unknown;
      const copy = copyFile(sourcePath, path).then(
        () => "copied" as const,
        (cause: unknown) => {
          copyCause = cause;
          return "failed" as const;
        },
      );
      const cancelled = new Promise<"cancelled">((resolve) => {
        const stop = () => resolve("cancelled");
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
        detach = () => signal.removeEventListener("abort", stop);
      });
      const raced = await Promise.race([copy, cancelled]).finally(() =>
        detach(),
      );
      if (raced === "cancelled") {
        this.#pendingStagedDirectories.add(stagedDirectory);
        const tracked: Promise<unknown> = copy.finally(() => {
          this.#unsettledCopies.delete(stagedDirectory);
        });
        this.#unsettledCopies.set(stagedDirectory, tracked);
        return err(cancelledBy(operation, signal));
      }
      if (raced === "failed") throw copyCause;
      const digest = await sha256File(path, signal);
      if (digest !== expectedSha256) {
        const staged = directory;
        await rm(staged, { recursive: true, force: true }).catch(() => {
          this.#pendingStagedDirectories.add(staged);
        });
        return err(
          new AnalysisOutputError(
            operation,
            `The target file changed after admission: ${sourcePath} no longer matches the admitted SHA-256. Re-admit the artifact before analyzing it.`,
          ),
        );
      }
      return ok({ directory, path });
    } catch (cause) {
      const staged = directory;
      if (staged !== undefined)
        await rm(staged, { recursive: true, force: true }).catch(() => {
          this.#pendingStagedDirectories.add(staged);
        });
      if (signal.aborted) return err(cancelledBy(operation, signal));
      return err(
        new AnalysisOutputError(
          operation,
          `Unable to stage the target copy for digest verification: ${errorMessage(cause)}`,
        ),
      );
    }
  }

  #stopAndRetire(session: Radare2Session): Promise<StopOutcome> {
    const retirement = (async (): Promise<StopOutcome> => {
      const stopped = await this.#stopSession(session);
      if (stopped.status !== "incomplete") {
        this.#sessions.delete(session.id);
        await this.#discardStagedDirectory(session.debugProfileDirectory);
        await this.#discardStagedDirectory(session.stagedTargetDirectory);
        const failed = [
          session.debugProfileDirectory,
          session.stagedTargetDirectory,
        ].filter(
          (directory): directory is string =>
            directory !== undefined &&
            this.#pendingStagedDirectories.has(directory),
        );
        if (failed.length > 0) {
          this.#closedStagedDirectories.set(session.id, failed);
          return {
            status: "verified-cleanup",
            directoryFailure: this.#stagedDirectoryCleanupFailure(
              session.id,
              failed,
            ),
          };
        }
        this.#closedStagedDirectories.delete(session.id);
      }
      return stopped;
    })();
    this.#activeRetirements.add(retirement);
    this.#retiring.set(session.id, retirement);
    void retirement
      .catch(() => undefined)
      .finally(() => {
        this.#activeRetirements.delete(retirement);
        this.#retiring.delete(session.id);
      });
    return retirement;
  }

  async #discardStagedDirectory(directory: string | undefined): Promise<void> {
    if (directory === undefined) return;
    try {
      await rm(directory, { recursive: true, force: true });
    } catch {
      this.#pendingStagedDirectories.add(directory);
    }
  }

  async #pruneStagedDirectories(): Promise<AnalysisError | undefined> {
    const retained: string[] = [];
    const copying: string[] = [];
    for (const directory of [...this.#pendingStagedDirectories]) {
      if (this.#unsettledCopies.has(directory)) {
        copying.push(directory);
        continue;
      }
      try {
        await rm(directory, { recursive: true, force: true });
        this.#pendingStagedDirectories.delete(directory);
        for (const [id, tracked] of this.#closedStagedDirectories) {
          const rest = tracked.filter((one) => one !== directory);
          if (rest.length === 0) this.#closedStagedDirectories.delete(id);
          else this.#closedStagedDirectories.set(id, rest);
        }
      } catch {
        retained.push(directory);
      }
    }
    if (retained.length === 0 && copying.length === 0) return undefined;
    const resources = [...retained, ...copying];
    const pendingStagedDirectories = this.#pendingStagedDirectories;
    const unsettledCopies = this.#unsettledCopies;
    return new AnalysisOutputError(
      this.#closeOperation,
      copying.length > 0
        ? "A cancelled staged-target copy had not settled before close; the engine is stopped and the directory stays tracked for cleanup retries."
        : "A staged Radare2 session directory could not be removed after the verified stop; the engine is stopped and the directory stays tracked for cleanup retries.",
      {
        cleanup: {
          reason:
            "Staged session directories and cancelled copies stay tracked for cleanup retries.",
          resources,
        },
      },
    ).bindCleanupReleaseClaim({
      get cleanupReleased(): boolean {
        return (
          resources.every(
            (directory) => !pendingStagedDirectories.has(directory),
          ) && unsettledCopies.size === 0
        );
      },
    });
  }

  async #stopSession(session: Radare2Session): Promise<StopOutcome> {
    session.closing = true;
    if (session.stopAttempt !== undefined) return session.stopAttempt;
    session.stopAttempt = this.#stopProcess(session).then(
      (result) => {
        if (result.status === "incomplete") {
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
        return {
          status: "incomplete" as const,
          reason: errorMessage(cause),
        };
      },
    );
    return session.stopAttempt;
  }

  #cancelledAfterStop(
    operation: string,
    signal: AbortSignal | undefined,
    original: AnalysisError,
    directoryFailure?: AnalysisError,
  ): AnalysisError {
    if (directoryFailure !== undefined)
      return analysisErrorWithCleanupDependencies(
        original,
        directoryFailure,
        operation,
      );
    if (signal?.aborted !== true) return original;
    return cancelledBy(
      operation,
      signal,
      original.partialObservation === undefined
        ? {}
        : { partialObservation: original.partialObservation },
    );
  }

  async #errorAfterProtocolFailure(
    operation: string,
    session: Radare2Session,
    cause: unknown,
    signal?: AbortSignal,
  ): Promise<AnalysisError> {
    const stopped = await this.#stopAndRetire(session);
    if (stopped.status === "incomplete")
      return this.#retainCleanupFailure(session, operation, stopped.reason, {
        cause,
      });
    return this.#cancelledAfterStop(
      operation,
      signal,
      new AnalysisCapabilityUnavailableError(
        "radare2",
        operation,
        session.protocolError ?? "Radare2 session protocol failed.",
        { cause },
      ),
      stopped.directoryFailure,
    );
  }

  #retainCleanupFailure(
    session: Radare2Session,
    operation: string,
    reason: string,
    options: AnalysisErrorOptions = {},
  ): AnalysisError {
    const message = `The owned Radare2 process could not be confirmed stopped: ${reason}`;
    if (Object.keys(options).length === 0) {
      const reused = [...session.cleanupFailures].find(
        (failure) =>
          failure instanceof AnalysisCapabilityUnavailableError &&
          failure.operation === operation &&
          failure.reason === message,
      );
      if (reused !== undefined) return reused;
    }
    const failure = new AnalysisCapabilityUnavailableError(
      "radare2",
      operation,
      `The owned Radare2 process could not be confirmed stopped: ${reason}`,
      { ...options, cleanup: { reason, resources: [session.id] } },
    );
    session.cleanupRelease ??= new AnalysisCleanupRelease();
    session.cleanupRelease.bind(failure);
    session.cleanupFailures.add(failure);
    return failure;
  }

  #startupCapturedOutput(session: Radare2Session) {
    const output = session.supervisor.snapshot();
    const partialFrame =
      session.bufferedFrameBytes === 0
        ? ""
        : Buffer.concat(
            session.frameChunks,
            session.bufferedFrameBytes,
          ).toString("utf8");
    const protocolOutput = [...session.history, partialFrame]
      .filter((frame) => frame.length > 0)
      .join("\n");
    const protocolBytes = Buffer.from(protocolOutput, "utf8");
    let stdoutBytes = Math.min(protocolBytes.length, MAX_DIAGNOSTIC_BYTES);
    while (
      stdoutBytes > 0 &&
      stdoutBytes < protocolBytes.length &&
      (protocolBytes[stdoutBytes]! & 0xc0) === 0x80
    )
      stdoutBytes -= 1;
    return {
      stdout: protocolBytes.subarray(0, stdoutBytes).toString("utf8"),
      stderr: output.stderr.text,
      truncated:
        session.historyTruncated ||
        protocolBytes.length > stdoutBytes ||
        output.diagnosticTruncated === true,
    };
  }
}

const defaultStopSession = async (
  session: Radare2Session,
): Promise<StopOutcome> => {
  const stdin = session.launched.process.stdin;
  if (
    stdin !== null &&
    stdin !== undefined &&
    !stdin.destroyed &&
    stdin.writable
  ) {
    try {
      stdin.write("q\n");
    } catch {}
  }
  if (!session.exited)
    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout;
      const onExit = (): void => {
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        session.launched.process.off("exit", onExit);
        resolve();
      }, CLEANUP_COMMAND_TIMEOUT_MS);
      session.launched.process.once("exit", onExit);
    });
  if (!session.exited && session.debug && session.platform === "darwin") {
    try {
      process.kill(-(session.launched.process.pid ?? 0), "SIGKILL");
    } catch {}
    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout;
      const onExit = (): void => {
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        session.launched.process.off("exit", onExit);
        resolve();
      }, CLEANUP_COMMAND_TIMEOUT_MS);
      session.launched.process.once("exit", onExit);
    });
  }
  const stopped = await session.supervisor.stop();
  return stopped.status === "incomplete"
    ? { status: "incomplete", reason: stopped.reason }
    : { status: "verified-cleanup" };
};

const waitForFrame = (
  operation: string,
  session: Radare2Session,
  timeoutMs: number,
  signal?: AbortSignal,
  timeoutError?: () => Error,
): Promise<Radare2Frame> => {
  if (signal?.aborted) return Promise.reject(cancelledBy(operation, signal));
  const queued = session.frames.shift();
  if (queued !== undefined) {
    session.queuedFrameBytes -= queued.queueChargeBytes;
    return Promise.resolve(queued.frame);
  }
  if (session.exited) return Promise.reject(new Radare2ProcessExitError(""));
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const index = session.frameWaiters.indexOf(waiter);
      if (index >= 0) session.frameWaiters.splice(index, 1);
    };
    const onAbort = (): void => {
      cleanup();
      if (isAborted(signal)) reject(cancelledBy(operation, signal));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(timeoutError?.() ?? new Radare2FrameTimeoutError());
    }, timeoutMs);
    const waiter = {
      resolve: (frame: Radare2Frame): void => {
        cleanup();
        resolve(frame);
      },
      reject: (cause: Error): void => {
        cleanup();
        reject(cause);
      },
    };
    session.frameWaiters.push(waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
};

const waitForTurn = (
  operation: string,
  previous: Promise<void>,
  signal?: AbortSignal,
): Promise<void> => {
  if (signal === undefined) return previous;
  if (signal.aborted) return Promise.reject(cancelledBy(operation, signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      if (isAborted(signal)) reject(cancelledBy(operation, signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void previous.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
};

const boundedText = (value: string): string =>
  ellipsisExcerpt(value, MAX_FAILURE_FRAME_BYTES);

interface PartialCapture {
  readonly text: string;
  readonly truncated: boolean;
  readonly invalidUtf8: boolean;
}

const isUtf8LeadByte = (byte: number): boolean => byte >= 0xc2 && byte <= 0xf4;

const capturePartialBytes = (bytes: Buffer): PartialCapture => {
  const cut = bytes.length > MAX_FAILURE_FRAME_BYTES;
  const ceiling = cut ? bytes.subarray(0, MAX_FAILURE_FRAME_BYTES) : bytes;
  let end = ceiling.length;
  if (cut && end > 0 && !isUtf8(ceiling)) {
    for (let drop = 1; drop <= 3 && drop < ceiling.length; drop += 1) {
      const lead = ceiling[ceiling.length - drop];
      if (
        lead !== undefined &&
        isUtf8LeadByte(lead) &&
        isUtf8(ceiling.subarray(0, ceiling.length - drop))
      ) {
        end = ceiling.length - drop;
        break;
      }
    }
  }
  return {
    text: ceiling.subarray(0, end).toString("utf8"),
    truncated: cut,
    invalidUtf8: !isUtf8(bytes),
  };
};

const capturePartialText = (value: string): PartialCapture =>
  capturePartialBytes(Buffer.from(value, "utf8"));

const captureBufferedFrame = (session: Radare2Session): PartialCapture =>
  capturePartialBytes(
    Buffer.concat(session.frameChunks, session.bufferedFrameBytes),
  );

const radare2RequestTooLarge = (
  operation: string,
  request: string,
): AnalysisError => {
  const requestBytes = Buffer.byteLength(request, "utf8");
  const { fixedAllowance } = fixedAllowanceOptions(
    "The radare2 request line allowance",
    "bytes",
    {
      limit: MAX_REQUEST_LINE_BYTES,
      unit: "bytes",
      narrowing:
        "Send a shorter command, or split the work across several commands.",
    },
  );
  return fixedCeilingConstraint(
    operation,
    "transport",
    `The radare2 request line of ${requestBytes} bytes exceeds the ${MAX_REQUEST_LINE_BYTES}-byte prompt buffer radare2 reads it with; the command was not sent and the session is unchanged.`,
    fixedAllowance,
    {
      requestSent: false,
      diagnostics: {
        boundary: "provider-transport",
        max_request_line_bytes: MAX_REQUEST_LINE_BYTES,
        request_bytes: requestBytes,
      },
    },
  );
};

export const radare2LookupFailure = (
  operation: string,
  command: string,
  failure: ProviderExecutableLookupFailure,
): AnalysisError =>
  new AnalysisCapabilityUnavailableError(
    "radare2",
    operation,
    failure.kind === "not_found"
      ? "Configured command was not found on PATH"
      : failure.kind === "expired"
        ? "The PATH search for the configured command exceeded its wall clock"
        : `Configured command could not be searched on PATH (invalid PATHEXT entry ${JSON.stringify(failure.extension)})`,
    {
      userMessage:
        failure.kind === "not_found"
          ? `Could not find the selected radare2 command ${JSON.stringify(command)} on PATH; REA did not search the current directory.`
          : failure.kind === "expired"
            ? `The PATH search for the selected radare2 command ${JSON.stringify(command)} did not finish within its wall clock; a stalled filesystem can hold the scan.`
            : `Could not search PATH for the selected radare2 command ${JSON.stringify(command)}: PATHEXT entry ${JSON.stringify(failure.extension)} is not a filename extension.`,
      remediationAction: RADARE2_COMMAND_REPAIR.remediationAction,
      diagnostics: {
        boundary: "provider-lookup",
        command,
        lookup_failure: failure.kind,
        ...(failure.kind === "invalid_extension"
          ? { pathext_entry: failure.extension }
          : {}),
      },
    },
  );

const recentStderrText = (session: Radare2Session): string => {
  const excerpt = utf8TailExcerpt(
    session.recentStderr.toString("utf8"),
    MAX_RECENT_STDERR_BYTES,
  );
  return excerpt.truncated || session.recentStderrTruncated
    ? `…${excerpt.text}`
    : excerpt.text;
};

const boundedFrameBytes = (session: Radare2Session): Buffer => {
  const bytes = Buffer.concat(session.frameChunks, session.bufferedFrameBytes);
  return bytes.length > MAX_FAILURE_FRAME_BYTES
    ? bytes.subarray(0, MAX_FAILURE_FRAME_BYTES)
    : bytes;
};
