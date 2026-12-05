import { GhidraRunStatus } from "./GhidraRunStatus.js";
import {
  ghidraStartupHeartbeat,
  reportGhidraQueueBoundary,
  tailGhidraProgress,
} from "./GhidraProgress.js";
import {
  ghidraAsciiLiteralCandidate,
  ghidraAsciiLiteralSubstring,
} from "./GhidraLiteralSearch.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  fileSnapshotPartialObservationSchema,
  type FileSnapshotPartialObservation,
} from "../domain/fileSnapshotObservation.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type { Socket } from "node:net";
import type {
  ProgressReporter,
  ProgressUpdate,
} from "../ports/ProgressReporter.js";

import {
  AnalysisCancelledError,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { NativeValueFlowLimits } from "../domain/native/nativeValueFlow.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { AnalysisCleanupRelease } from "../domain/analysisCleanupRelease.js";
import {
  providerRetryAction,
  type ProviderOperationHealth,
} from "../domain/providerOperationHealth.js";
import { readRuntimeSetting } from "../config/runtimeAnalysisSettings.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  retainCloseOutcome,
  type EngineCloseReport,
} from "../domain/engineCloseReport.js";
import { silentLogger } from "../logger.js";
import type { Logger } from "pino";
import {
  readLinuxCgroupMemoryState,
  type LinuxCgroupMemoryState,
} from "../process/LinuxCgroupMemory.js";
import { PendingOperations } from "../process/PendingOperations.js";
import {
  JsonLineBridgeReader,
  type JsonLineBridgeFailure,
} from "../process/JsonLineBridgeReader.js";
import {
  AbortedWait,
  waitForAbortable,
  waitForRetainedResult,
} from "../process/AbortablePromise.js";
import { SharedStartupAttempt } from "../process/SharedStartupAttempt.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import { ProviderStartupDeadline } from "../process/ProviderDeadline.js";
import { ProviderRunLineage } from "../process/ProviderRunLineage.js";
import {
  type ProviderProcessDiagnostic,
  type ProviderProcessOutputCheckpoint,
  type ProviderProcessSnapshot,
  ProviderProcessSupervisor,
} from "../process/ProviderProcess.js";
import { DEFAULT_GHIDRA_STARTUP_TIMEOUT_MS } from "../domain/analysisResourceLimits.js";
import { DEFAULT_BRIDGE_MAX_REQUEST } from "../config/bridgeMaxRequestBytes.js";
import {
  bridgeReplyOversizeError,
  DEFAULT_BRIDGE_MAX_REPLY,
} from "../config/bridgeMaxReplyBytes.js";
import type {
  GhidraClientOptions,
  GhidraRequestOptions,
  GhidraStartResult,
} from "./GhidraClientTypes.js";
import type { GhidraInventoryOperation } from "./GhidraInventoryValues.js";
import type { GhidraFunctionOperation } from "./GhidraFunctionValues.js";
import {
  createGhidraDiagnostics,
  ghidraDiagnosticStream,
  ghidraFailureOutput,
  GHIDRA_PROCESS_DIAGNOSTIC_BYTES,
  type GhidraDiagnosticsScope,
} from "./GhidraDiagnostics.js";
import { GhidraLaunchError, type GhidraLaunch } from "./GhidraLauncher.js";
import { GhidraReadAheadCancellation } from "./GhidraReadAheadCancellation.js";
import { GhidraRequestQueue } from "./GhidraRequestQueue.js";
import { DEFAULT_GHIDRA_CANCEL_GRACE } from "../config/ghidraCancelGrace.js";
import {
  bindGhidraSessionFailure,
  isGhidraCleanupCarrier,
  GHIDRA_STARTUP_DEADLINE_ELAPSED,
  GhidraSessionError,
} from "./GhidraSessionError.js";
import {
  GHIDRA_MUTATING_OPERATIONS,
  isGhidraShutdownAcknowledgement,
  parseGhidraSessionInfo,
  type GhidraSessionInfo,
} from "./GhidraSessionValues.js";
import { createGhidraTargetSnapshot } from "./GhidraTargetSnapshot.js";
import { attestGhidraDosSnapshot } from "./GhidraDosSnapshot.js";
import {
  nativeLoadImagePartialObservationSchema,
  type NativeLoadImage,
  type NativeLoadImageObservation,
  type NativeLoadImagePartialObservation,
} from "../domain/native/nativeLoadImage.js";
import {
  ArtifactResourceScope,
  ArtifactReaderFailure,
  artifactFileCancellationCause,
  artifactFilePrimaryFacts,
  bindArtifactFileCleanup,
  withArtifactRegularFile,
  readArtifactFileChunks,
} from "../resources/index.js";
import { readBoundedFileBytes } from "../process/BoundedFileBytes.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import {
  assertRegularFileActive,
  RegularFileChangedError,
  sameRegularFileState,
} from "../filesystem/RegularFile.js";
import { redactExplicitText } from "../domain/explicitSensitiveValues.js";

export type GhidraTargetSnapshot =
  | { readonly kind: "captured"; readonly bytes: Buffer }
  | {
      readonly kind: "over-capacity";
      readonly sourceBytesAtLeast: number;
      readonly maximumBytes: number;
    };
import { connectGhidraSocket } from "./GhidraSocketConnection.js";
import {
  createGhidraEndpoint,
  defaultGhidraTransport,
  type GhidraEndpoint,
} from "./GhidraTransport.js";
import { GhidraWire } from "./GhidraClientWire.js";
import {
  ghidraRemoteError,
  ghidraReplyEnvelope,
  GhidraRemoteError,
  type GhidraBridgeResponse,
} from "./protocol.js";
import { completeGhidraStartupHandshake } from "./GhidraClientStartup.js";
import { ghidraSessionRoot } from "./GhidraSessionRoot.js";
import {
  GhidraCheckpoint,
  GhidraCheckpointBusyError,
  GhidraCheckpointSupersededError,
  type GhidraPackedProgram,
} from "./GhidraCheckpoint.js";
import {
  ghidraCheckpointSaveWaitLimit,
  ghidraCheckpointSaveWaitRecovery,
} from "../config/ghidraCheckpointSaveWait.js";
import { errorMessage } from "../kernel/errorMessage.js";

const SHUTDOWN_TIMEOUT_MS = 10_000;
/**
 * Bound for draining launcher output into failure evidence. A failed startup
 * gets it as its finalize budget, separate from the startup budget it may
 * have exhausted.
 */
const OUTPUT_DRAIN_MS = 1_000;
const SESSION_ROOT = ghidraSessionRoot();

type GhidraStartupAttempt = SharedStartupAttempt<GhidraStartResult>;

/** Closed Java-bridge operation union callable after the exact handshake. */
export type GhidraOperation =
  | GhidraInventoryOperation
  | GhidraFunctionOperation;

/** Owns an authenticated private Ghidra session with transport-bound mutation authority. */
export class GhidraClient {
  readonly #options: Required<
    Pick<GhidraClientOptions, "startupTimeoutMs" | "transport" | "platform">
  > &
    GhidraClientOptions;
  readonly #logger: Logger;
  readonly #pending = new PendingOperations<
    number,
    Result<JsonValue, GhidraSessionError>
  >();
  #socket: Socket | undefined;
  #detachSocket: (() => void) | undefined;
  #launch: GhidraLaunch | undefined;
  #process: ProviderProcessSupervisor | undefined;
  #runtimeRoot: PrivateRuntimeRoot | undefined;
  #socketRoot: PrivateRuntimeRoot | undefined;
  #endpointPath: string | undefined;
  #snapshotPath: string | undefined;
  #memoryCgroupBaseline: LinuxCgroupMemoryState | undefined;
  readonly #fileResources = new ArtifactResourceScope();
  readonly #checkpoint: GhidraCheckpoint | undefined;
  #checkpointStaging:
    | { readonly path: string; readonly disposition: "publish" | "discard" }
    | undefined;
  #checkpointRestore: GhidraPackedProgram | undefined;
  #runStatus: GhidraRunStatus | undefined;
  /**
   * This session holds Program edits whose save was refused; it can never
   * succeed later, so the next close discards and reports them.
   */
  #checkpointSaveRefused = false;
  /**
   * Set when the JVM holding edits whose save was refused has stopped, until
   * the close that stopped it reports the discard with its outcome.
   */
  #releasedUnsaved: EngineCloseReport | undefined;
  /** Reported by every cleanup failure until a close releases everything. */
  #cleanupRelease = new AnalysisCleanupRelease();
  #targetAdmission: JsonValue | undefined;
  #token: string | undefined;
  // Retain authentication identities for diagnostics from late request settlement.
  readonly #authenticationTokens = new Set<string>();
  #runId: string | undefined;
  readonly #lineage = new ProviderRunLineage();
  #nextId = 1;
  #closing = false;
  #processSnapshot: ProviderProcessSnapshot | undefined;
  #startupOutputCheckpoint: ProviderProcessOutputCheckpoint | undefined;
  #activeOutputCheckpoint: ProviderProcessOutputCheckpoint | undefined;
  #outputDrainPromise: Promise<boolean> | undefined;
  #outputDrainIncomplete = false;
  #lastDiagnostics: Readonly<Record<string, JsonValue>> = {};
  #startupAttempt: GhidraStartupAttempt | undefined;
  /**
   * The last startup that ran out its deadline, with that deadline. Another
   * import of the same target and profile under the same deadline would run
   * it out again, so a later start returns this failure until the deadline
   * changes or the client is closed.
   */
  #elapsedStartup:
    | { readonly timeoutMs: number; readonly failure: GhidraSessionError }
    | undefined;
  #closePromise: Promise<void> | undefined;
  #closeForced = false;
  /**
   * Owned by the queued graceful close from the moment it is requested, so a
   * forced stop that escalates it aborts its final checkpoint save's wait for
   * another session's publication lease whenever that save starts.
   */
  #closeEscalation: AbortController | undefined;
  readonly #failure = bindGhidraSessionFailure(
    (scope) => this.#diagnostics(scope),
    (value, incomplete) => this.#redactAuthentication(value, incomplete),
  );
  readonly #wire: GhidraWire;
  readonly #requestQueue: GhidraRequestQueue;
  readonly #readAheadCancellation: GhidraReadAheadCancellation;
  readonly #replies = new JsonLineBridgeReader<
    GhidraBridgeResponse,
    GhidraRemoteError
  >({
    envelope: ghidraReplyEnvelope,
    maxReplyBytes: () => this.#wire.replyLimit().maximumBytes,
    deliver: (response) => {
      if (!this.#pending.has(response.id)) return false;
      this.#pending.settle(
        response.id,
        response.ok
          ? ok(response.result)
          : err(this.#remoteFailure(ghidraRemoteError(response.error))),
      );
      return true;
    },
    wasSent: (id) => id < this.#nextId,
    rejectInFlight: (cause) => {
      if (this.#pending.size === 0) return false;
      this.#failAll(this.#remoteFailure(cause));
      return true;
    },
    fail: (failure) => this.#abortReplyStream(failure),
  });
  readonly #onSocketData = (chunk: Buffer): void => {
    this.#replies.push(chunk);
  };
  readonly #onSocketEnd = (): void => {
    this.#replies.finish();
  };
  readonly #onSocketError = (): void => {
    this.#failAll(this.#failure("process", "Ghidra bridge socket failed"));
  };
  readonly #onSocketClose = (): void => {
    if (!this.#closing)
      this.#failAll(this.#failure("process", "Ghidra bridge socket closed"));
  };
  constructor(options: GhidraClientOptions) {
    this.#checkpoint =
      options.checkpoint === undefined
        ? undefined
        : new GhidraCheckpoint(
            options.checkpoint,
            this.#fileResources,
            options.checkpointSaveWait,
          );
    this.#options = {
      ...options,
      startupTimeoutMs:
        options.startupTimeoutMs ?? DEFAULT_GHIDRA_STARTUP_TIMEOUT_MS,
      platform: options.platform ?? HOST_PLATFORM.platform,
      transport:
        options.transport ??
        defaultGhidraTransport(options.platform ?? HOST_PLATFORM.platform),
    };
    this.#logger = options.logger ?? silentLogger;
    this.#wire = new GhidraWire({
      getSocket: () => this.#socket,
      getToken: () => this.#token,
      nextId: () => this.#nextId++,
      pending: this.#pending,
      logger: this.#logger,
      failure: this.#failure,
      bridgeMaxRequestBytes:
        options.bridgeMaxRequestBytes ?? DEFAULT_BRIDGE_MAX_REQUEST,
      bridgeMaxReplyBytes:
        options.bridgeMaxReplyBytes ?? DEFAULT_BRIDGE_MAX_REPLY,
    });
    this.#requestQueue = new GhidraRequestQueue(
      async (method, parameters, requestOptions) => {
        const owner = this.#process;
        const checkpoint = owner?.checkpointOutput();
        const token = this.#token;
        this.#activeOutputCheckpoint = checkpoint;
        try {
          const result = await this.#wire.request(
            method,
            parameters,
            requestOptions,
          );
          if (
            !result.ok &&
            (result.error.kind === "process" ||
              result.error.kind === "protocol")
          ) {
            const drained = await this.#drainOutputBounded(
              requestOptions.signal,
            );
            return err(
              await this.#withMemoryCgroupEvidence(
                this.#refreshProcessFailure(
                  result.error,
                  owner,
                  checkpoint,
                  token,
                  !drained,
                ),
              ),
            );
          }
          return result;
        } finally {
          if (this.#activeOutputCheckpoint === checkpoint)
            this.#activeOutputCheckpoint = undefined;
        }
      },
      this.#failure,
      () => this.#stopAfterActiveCancellation(),
      {
        interruptible: (method) => !GHIDRA_MUTATING_OPERATIONS.has(method),
        grace: options.cancelGrace ?? DEFAULT_GHIDRA_CANCEL_GRACE,
      },
    );
    this.#readAheadCancellation = new GhidraReadAheadCancellation(
      (generation) => this.#abandonDecompileReadAhead(generation),
    );
  }

  /** Launch Ghidra once and require its exact post-analysis handshake. */
  start(
    signal?: AbortSignal,
    progress?: ProgressReporter,
  ): Promise<GhidraStartResult> {
    if (
      progress !== undefined &&
      !this.#startupSucceeded() &&
      !signal?.aborted
    ) {
      const waiting = this.#withProgressHeartbeat(this.start(signal), {
        intervalMs:
          this.#options.checkpoint?.queue_build === undefined ? 10_000 : 2_000,
        startup: true,
        signal,
        progress,
        createUpdate: (elapsedSeconds) =>
          ghidraStartupHeartbeat(
            elapsedSeconds,
            this.#options.checkpoint?.queue_build === undefined
              ? undefined
              : (this.#runId ?? this.#options.runId),
          ),
      });
      return this.#options.checkpoint?.queue_build === undefined
        ? waiting
        : this.#reportQueueBoundaries(waiting, progress, signal);
    }
    if (signal?.aborted === true)
      return Promise.resolve(err(this.#startupWaitCancellation(signal)));
    if (this.#closePromise !== undefined)
      return waitForAbortable(this.#closePromise, signal).then(
        (closed) =>
          closed instanceof AbortedWait
            ? err(this.#startupWaitCancellation(signal))
            : this.start(signal),
        (cause: unknown) =>
          err(
            new GhidraSessionError(
              "process",
              "Ghidra cleanup remains incomplete",
              this.#diagnostics(),
              { cause, cleanupFailure: this.#cleanupError(cause) },
            ),
          ),
      );
    const current = this.#startupAttempt;
    if (current !== undefined) {
      if (current.signal.aborted)
        return this.#retryAfterAbortedStartup(current, signal);
      return this.#waitForStartup(current, signal);
    }
    const elapsed = this.#repeatedElapsedStartup();
    if (elapsed !== undefined) return Promise.resolve(err(elapsed));
    const attempt = new SharedStartupAttempt((signal) => this.#start(signal));
    const { promise } = attempt;
    this.#startupAttempt = attempt;
    void promise.then(
      (result) => {
        if (
          !result.ok &&
          this.#startupAttempt === attempt &&
          result.error.cleanupFailure === undefined
        ) {
          this.#startupAttempt = undefined;
          const { kind, timeoutMs, message } = result.error;
          if (
            kind === "timeout" &&
            timeoutMs !== undefined &&
            message === GHIDRA_STARTUP_DEADLINE_ELAPSED
          )
            this.#elapsedStartup = { timeoutMs, failure: result.error };
        }
      },
      (cause: unknown) => {
        this.#logger.debug(
          { error: errorMessage(cause) },
          "Ghidra startup promise rejected during bookkeeping",
        );
        if (this.#startupAttempt === attempt) this.#startupAttempt = undefined;
      },
    );
    return this.#waitForStartup(attempt, signal);
  }

  /** The startup deadline in effect now: a runtime update, else the launch seed. */
  #readStartupTimeout() {
    return readRuntimeSetting(
      () =>
        this.#options.readStartupTimeoutMs?.() ??
        this.#options.startupTimeoutMs,
    );
  }

  /** The recorded deadline failure, while the effective deadline is unchanged. */
  #repeatedElapsedStartup(): GhidraSessionError | undefined {
    const elapsed = this.#elapsedStartup;
    if (elapsed === undefined) return undefined;
    // An unreadable setting is reported by the next startup attempt itself.
    const current = this.#readStartupTimeout();
    if (current.ok && current.value === elapsed.timeoutMs)
      return elapsed.failure;
    this.#elapsedStartup = undefined;
    return undefined;
  }

  /** Preserve cleanup failures for the last caller leaving shared startup. */
  async #waitForStartup(
    attempt: GhidraStartupAttempt,
    signal: AbortSignal | undefined,
  ): Promise<GhidraStartResult> {
    const waited = await attempt.wait(signal);
    if (waited.status === "completed") return waited.value;
    if (waited.status === "stopped" && !waited.value.ok) return waited.value;
    return err(this.#startupWaitCancellation(signal));
  }

  /** Wait for abandoned startup cleanup before retrying under the new caller. */
  async #retryAfterAbortedStartup(
    attempt: GhidraStartupAttempt,
    signal: AbortSignal | undefined,
  ): Promise<GhidraStartResult> {
    if (signal?.aborted === true)
      return err(this.#startupWaitCancellation(signal));
    const waited = await waitForRetainedResult(attempt.promise, signal);
    if (waited instanceof AbortedWait)
      return err(this.#startupWaitCancellation(signal));
    if (waited.ok || waited.error.cleanupFailure !== undefined) return waited;
    return this.start(signal);
  }

  async #withProgressHeartbeat<Value>(
    pending: Promise<Value>,
    options: {
      readonly intervalMs: number;
      readonly startup?: true;
      readonly signal: AbortSignal | undefined;
      readonly progress: ProgressReporter;
      readonly createUpdate: (elapsedSeconds: number) => ProgressUpdate;
    },
  ): Promise<Value> {
    const { intervalMs, signal, progress, createUpdate } = options;
    const startedAt = performance.now();
    let active = true;
    let reporting = false;
    let lastMessage: string | undefined;
    const timer = setInterval(() => {
      if (!active || reporting || signal?.aborted) return;
      reporting = true;
      void Promise.resolve()
        .then(async () => {
          if (!active || signal?.aborted) return;
          const logPath =
            options.startup === true ? this.#launch?.ghidraLogPath : undefined;
          const observed =
            logPath === undefined
              ? undefined
              : await tailGhidraProgress(
                  logPath,
                  this.#fileResources,
                  signal,
                ).catch(() => undefined);
          if (!active || signal?.aborted) return;
          if (observed !== undefined && observed.message !== lastMessage) {
            lastMessage = observed.message;
            return progress.report({
              ...observed,
              ...(this.#runId === undefined ? {} : { runId: this.#runId }),
            });
          }
          if (observed !== undefined) return;
          return progress.report(
            createUpdate(Math.floor((performance.now() - startedAt) / 1000)),
          );
        })
        // Notification failure does not release or alter the owned Ghidra work.
        .catch(() => {})
        .finally(() => {
          reporting = false;
        });
    }, intervalMs);
    try {
      return await pending;
    } finally {
      active = false;
      clearInterval(timer);
    }
  }

  async #reportQueueBoundaries(
    waiting: Promise<GhidraStartResult>,
    progress: ProgressReporter,
    signal?: AbortSignal,
  ): Promise<GhidraStartResult> {
    const runId = this.#runId ?? this.#options.runId;
    const starting = reportGhidraQueueBoundary(progress, runId, "starting");
    const result = await waiting;
    if (result.ok && !signal?.aborted) {
      await starting;
      // The JVM can finish a small counted phase before the first timer tick.
      // Recover its latest durable measurement before the readiness receipt.
      const log = this.#launch?.ghidraLogPath;
      if (
        log !== undefined &&
        (this.#checkpointRestore === undefined ||
          this.#checkpointRestore.queue !== undefined)
      ) {
        const latest = await tailGhidraProgress(
          log,
          this.#fileResources,
          signal,
          {
            preferCounted: true,
          },
        ).catch(() => undefined);
        if (latest !== undefined && !signal?.aborted) {
          try {
            await progress.report({
              ...latest,
              ...(runId === undefined ? {} : { runId }),
            });
          } catch {
            // Observing progress does not own the startup outcome.
          }
        }
      }
      await reportGhidraQueueBoundary(
        progress,
        this.#runId ?? runId,
        "ready",
        this.#checkpointRestore,
      );
    }
    return result;
  }

  /** Revalidate live bridge, provider, run, and profile metadata. */
  async ping(
    options: GhidraRequestOptions = {},
  ): Promise<Result<GhidraSessionInfo, GhidraSessionError>> {
    const started = await this.start(options.signal);
    if (!started.ok) return started;
    const result = await this.#enqueue("ping", {}, options);
    if (!result.ok) return result;
    return this.#parseSessionInfo(result.value);
  }

  /** Execute one admitted operation through the serial per-Program queue.
   * Insensitive literal searches return conservative native candidates; the
   * inventory adapter owns shared matching and retains these raw source rows.
   */
  async callTool(
    operation: GhidraOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options: {
      readonly signal?: AbortSignal;
      readonly progress?: ProgressReporter;
      readonly decompileTimeoutSeconds?: number | null;
      readonly decompileMaxPayloadMiB?: number | null;
      readonly decompileReadAhead?: readonly string[];
      readonly valueFlowLimits?: NativeValueFlowLimits;
    } = {},
  ): Promise<Result<JsonValue, GhidraSessionError>> {
    const started = await this.start(options.signal, options.progress);
    if (!started.ok) return started;
    return this.#callTool(operation, parameters, options);
  }

  /** Dispatch against the connected bridge without invoking startup or retry. */
  callToolIfReady(
    operation: GhidraOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options: {
      readonly signal?: AbortSignal;
      readonly progress?: ProgressReporter;
    } = {},
  ): Promise<Result<JsonValue, GhidraSessionError> | undefined> {
    if (!this.isReady()) return Promise.resolve(undefined);
    return this.#callTool(operation, parameters, options);
  }

  /** Queue one request with the ceilings admitted in the caller's context. */
  #enqueue(
    method: string,
    parameters: JsonValue,
    options: GhidraRequestOptions,
  ): Promise<Result<JsonValue, GhidraSessionError>> {
    const limits = this.#wire.admitLimits();
    if (!limits.ok) return Promise.resolve(limits);
    return this.#requestQueue.run(method, parameters, {
      ...options,
      limits: limits.value,
    });
  }

  async #callTool(
    operation: GhidraOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options: {
      readonly signal?: AbortSignal;
      readonly progress?: ProgressReporter;
      readonly decompileTimeoutSeconds?: number | null;
      readonly decompileMaxPayloadMiB?: number | null;
      readonly decompileReadAhead?: readonly string[];
      readonly valueFlowLimits?: NativeValueFlowLimits;
    },
  ): Promise<Result<JsonValue, GhidraSessionError>> {
    // One worker pool. Ownership changes only when the wire writes the
    // read-ahead frame, after its admission checks. A request rejected while
    // queued or refused before the write leaves the current owner. A window
    // with no signal still replaces that owner.
    const readAhead = options.decompileReadAhead;
    const carriesReadAhead = readAhead !== undefined && readAhead.length > 1;
    const pattern =
      (operation === "search_procedures" || operation === "search_strings") &&
      parameters.mode === "literal" &&
      parameters.case_sensitive === false &&
      typeof parameters.pattern === "string"
        ? parameters.pattern
        : undefined;
    const asciiCandidate =
      pattern === undefined ? undefined : ghidraAsciiLiteralCandidate(pattern);
    const asciiSubstring =
      pattern !== undefined && asciiCandidate === null
        ? ghidraAsciiLiteralSubstring(pattern)
        : null;
    const pending = this.#enqueue(
      operation,
      pattern !== undefined
        ? {
            ...parameters,
            literal_ascii_candidate: asciiCandidate ?? null,
            ...(asciiSubstring === null
              ? {}
              : { literal_ascii_substring: asciiSubstring }),
          }
        : parameters,
      {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.decompileTimeoutSeconds === undefined
          ? {}
          : { decompileTimeoutSeconds: options.decompileTimeoutSeconds }),
        ...(options.valueFlowLimits === undefined
          ? {}
          : { valueFlowLimits: options.valueFlowLimits }),
        ...(options.decompileMaxPayloadMiB === undefined
          ? {}
          : { decompileMaxPayloadMiB: options.decompileMaxPayloadMiB }),
        ...(options.decompileReadAhead === undefined
          ? {}
          : { decompileReadAhead: options.decompileReadAhead }),
        ...(carriesReadAhead
          ? {
              onAdmitted: () =>
                this.#readAheadCancellation.takeOwnership(options.signal),
            }
          : {}),
      },
    );
    const settled =
      options.progress === undefined
        ? pending
        : this.#withProgressHeartbeat(pending, {
            intervalMs: 5_000,
            signal: options.signal,
            progress: options.progress,
            createUpdate: (elapsedSeconds) => ({
              phase: "ghidra_operation",
              completed: 0,
              total: null,
              message: `Waiting for Ghidra ${operation} (${String(elapsedSeconds)}s elapsed); bridge analysis may still be pending`,
            }),
          });
    try {
      return await settled;
    } finally {
      // Workers keep running after this reply. Abort during the caller's
      // own commit, journal, or next read still abandons them.
      if (carriesReadAhead) this.#readAheadCancellation.watch(options.signal);
    }
  }

  /**
   * Stop read-ahead whose carrying request has already returned. Sent without
   * the caller's signal: that signal is already aborted, and the queue would
   * otherwise refuse the cleanup.
   */
  #abandonDecompileReadAhead(generation: number): Promise<void> {
    if (!this.isReady() || !this.#readAheadCancellation.owns(generation))
      return Promise.resolve();
    // Written beside the FIFO, like cancel. A slow analysis request must
    // not keep a cancelled workflow's workers running.
    this.#wire.abandonReadAhead();
    return Promise.resolve();
  }

  /** Read the private immutable source for format parsers that require captured bytes. */
  readTargetSnapshot(
    maximumBytes?: number,
    signal?: AbortSignal,
  ): Promise<Result<GhidraTargetSnapshot, GhidraSessionError>> {
    return this.#withTargetSnapshot<GhidraTargetSnapshot>(
      async (handle, initial, path) => {
        if (
          maximumBytes !== undefined &&
          (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0)
        )
          throw new RangeError("Snapshot byte limit must be a safe integer");
        if (maximumBytes !== undefined && initial.size > maximumBytes)
          return {
            kind: "over-capacity",
            sourceBytesAtLeast: initial.size,
            maximumBytes,
          };
        const bytes = await readBoundedFileBytes(
          handle,
          maximumBytes ?? initial.size,
          {
            signal,
            expectedSize: initial.size,
            cancellationFailure: (reason) =>
              new ArtifactReaderFailure(
                "cancelled",
                "Snapshot read cancelled",
                { cause: reason },
              ),
          },
        );
        if (bytes === undefined || bytes.length !== initial.size)
          throw new RegularFileChangedError(path);
        return { kind: "captured", bytes };
      },
      (value, path) =>
        fileSnapshotPartialObservationSchema.parse({
          kind: "file-snapshot-read",
          path,
          admitted_sha256: this.#options.targetSha256,
          capture:
            value.kind === "captured"
              ? { status: "captured", bytes: value.bytes.length }
              : {
                  status: "over-capacity",
                  source_bytes_at_least: value.sourceBytesAtLeast,
                  maximum_bytes: value.maximumBytes,
                },
        }),
      signal,
    );
  }

  /** Measure the complete snapshot identity without retaining its bytes in memory. */
  hashTargetSnapshot(
    signal?: AbortSignal,
  ): Promise<
    Result<
      { readonly sha256: string; readonly bytes: number },
      GhidraSessionError
    >
  > {
    return this.#withTargetSnapshot(
      async (handle, initial, path) => {
        const hash = createHash("sha256");
        let bytes = 0;
        for await (const chunk of readArtifactFileChunks(handle, {
          end: initial.size,
          signal,
        })) {
          bytes += chunk.length;
          if (bytes > initial.size) throw new RegularFileChangedError(path);
          hash.update(chunk);
        }
        if (bytes !== initial.size) throw new RegularFileChangedError(path);
        return { sha256: hash.digest("hex"), bytes };
      },
      (value, path) =>
        fileSnapshotPartialObservationSchema.parse({
          kind: "file-snapshot-hash",
          path,
          ...value,
        }),
      signal,
    );
  }

  /**
   * Hash the immutable snapshot and each byte range in one streamed pass, so a
   * DOL section is verified without retaining the whole file in memory.
   */
  hashTargetSnapshotRanges(
    ranges: readonly { readonly start: number; readonly end: number }[],
    signal?: AbortSignal,
  ): Promise<
    Result<
      {
        readonly sha256: string;
        readonly bytes: number;
        readonly rangeSha256: readonly string[];
      },
      GhidraSessionError
    >
  > {
    return this.#withTargetSnapshot(
      async (handle, initial, path) => {
        for (const range of ranges)
          if (
            !Number.isSafeInteger(range.start) ||
            !Number.isSafeInteger(range.end) ||
            range.start < 0 ||
            range.end < range.start ||
            range.end > initial.size
          )
            throw new RangeError("Snapshot range must lie within the target");
        const hash = createHash("sha256");
        const rangeHashes = ranges.map(() => createHash("sha256"));
        let position = 0;
        for await (const chunk of readArtifactFileChunks(handle, {
          end: initial.size,
          signal,
        })) {
          const chunkEnd = position + chunk.length;
          if (chunkEnd > initial.size) throw new RegularFileChangedError(path);
          hash.update(chunk);
          ranges.forEach((range, index) => {
            const start = Math.max(range.start, position);
            const end = Math.min(range.end, chunkEnd);
            if (start < end)
              rangeHashes[index]?.update(
                chunk.subarray(start - position, end - position),
              );
          });
          position = chunkEnd;
        }
        if (position !== initial.size) throw new RegularFileChangedError(path);
        return {
          sha256: hash.digest("hex"),
          bytes: position,
          rangeSha256: rangeHashes.map((rangeHash) => rangeHash.digest("hex")),
        };
      },
      (value, path) =>
        fileSnapshotPartialObservationSchema.parse({
          kind: "file-snapshot-hash",
          path,
          sha256: value.sha256,
          bytes: value.bytes,
        }),
      signal,
    );
  }

  /** Compare MZ source identity without retaining unbounded appended overlays. */
  attestDosTargetSnapshot(
    observations: NativeLoadImageObservation,
    signal?: AbortSignal,
  ): Promise<Result<NativeLoadImage, GhidraSessionError>> {
    return this.#withTargetSnapshot(
      async (handle, initial, path) => {
        const result = await attestGhidraDosSnapshot(
          handle,
          initial.size,
          path,
          this.#options.targetSha256,
          observations,
          signal,
        );
        if (!result.ok) throw this.#failure("protocol", result.error);
        return result.value;
      },
      (result) =>
        nativeLoadImagePartialObservationSchema.parse({
          kind: "native-load-image",
          stage: "completed",
          result,
        }),
      signal,
    );
  }

  /**
   * Read caller-chosen positional ranges of the private immutable source. A
   * range past the end returns the bytes that exist. Nothing is retained as a
   * partial observation, so callers use this only for advisory reads.
   */
  readTargetSnapshotRanges<T>(
    read: (
      range: (position: number, length: number) => Promise<Uint8Array>,
      size: number,
    ) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<Result<T, GhidraSessionError>> {
    return this.#withTargetSnapshot(
      (handle, initial) =>
        read(
          (position, length) =>
            readFileHandleRange(handle, position, length, () =>
              assertRegularFileActive(signal),
            ),
          initial.size,
        ),
      undefined,
      signal,
    );
  }

  async #withTargetSnapshot<T>(
    read: (handle: FileHandle, initial: Stats, path: string) => Promise<T>,
    observe:
      | ((
          value: T,
          path: string,
        ) => FileSnapshotPartialObservation | NativeLoadImagePartialObservation)
      | undefined,
    signal?: AbortSignal,
  ): Promise<Result<T, GhidraSessionError>> {
    let completedObservation:
      | FileSnapshotPartialObservation
      | NativeLoadImagePartialObservation
      | undefined;
    try {
      return await this.#fileResources.run(async () => {
        const path = this.#snapshotPath;
        if (
          path === undefined ||
          this.#closing ||
          this.#closePromise !== undefined
        )
          return err(
            this.#failure(
              "protocol",
              "Ghidra target snapshot is unavailable before startup or after close",
            ),
          );
        return ok(
          await withArtifactRegularFile(
            path,
            this.#fileResources,
            signal,
            async ({ handle, initial }) => {
              assertRegularFileActive(signal);
              if (!Number.isSafeInteger(initial.size) || initial.size < 0)
                throw new RangeError("Snapshot size must be a safe integer");
              const value = await read(handle, initial, path);
              assertRegularFileActive(signal);
              const after = await handle.stat();
              assertRegularFileActive(signal);
              if (!sameRegularFileState(initial, after))
                throw new RegularFileChangedError(path);
              completedObservation = observe?.(value, path);
              return value;
            },
          ),
        );
      });
    } catch (cause: unknown) {
      const cancellation =
        cause instanceof ArtifactReaderFailure && cause.reason === "cancelled"
          ? { reason: artifactFileCancellationCause(cause) }
          : undefined;
      const { cause: primary, origin } = artifactFilePrimaryFacts(cause);
      let failure =
        origin === "owned-or-classified" &&
        primary instanceof GhidraSessionError
          ? primary
          : this.#failure(
              cancellation === undefined ? "protocol" : "cancelled",
              "Ghidra target snapshot read or finalization did not complete",
              cause,
              cancellation === undefined ? {} : { cancellation },
            );
      if (completedObservation !== undefined)
        failure = failure.withPartialObservation(completedObservation);
      if (
        cause instanceof ArtifactReaderFailure &&
        cause.cleanup !== undefined
      ) {
        const cleanup = new ProviderCleanupError(
          "ghidra",
          cause.cleanup.resources,
          { reason: this.#redactAuthentication(cause.cleanup.reason) },
          {
            operation: "read_target_snapshot",
            cause,
            partialObservation: completedObservation,
          },
        );
        bindArtifactFileCleanup(cause, cleanup);
        failure = failure.withCleanupFailure(cleanup);
      }
      return err(failure);
    }
  }

  /** This waiter owns its cancellation reason, independently of shared startup. */
  #startupWaitCancellation(
    signal: AbortSignal | undefined,
  ): GhidraSessionError {
    return this.#failure(
      "cancelled",
      "Ghidra startup wait was cancelled",
      signal?.reason,
      signal === undefined ? {} : { cancellation: { reason: signal.reason } },
    );
  }

  /** Stop the owned process group and remove all project/runtime artifacts. */
  async close(): Promise<Result<EngineCloseReport | null, AnalysisError>> {
    // The close that stops the JVM reports the discard once, whether a later
    // cleanup step fails or not; a close that fails before keeps the refusal.
    try {
      await this.#requestClose(false);
      return ok(this.#takeReleasedUnsaved());
    } catch (cause: unknown) {
      return err(
        retainCloseOutcome(
          this.#cleanupError(cause),
          this.#takeReleasedUnsaved(),
        ),
      );
    } finally {
      // Closing is the caller's explicit retry: the next start imports again.
      // Cleared after close settles, since a startup it waited for may have
      // recorded its elapsed deadline meanwhile.
      this.#elapsedStartup = undefined;
    }
  }

  #takeReleasedUnsaved(): EngineCloseReport | null {
    const report = this.#releasedUnsaved ?? null;
    this.#releasedUnsaved = undefined;
    return report;
  }

  #discardReport(): EngineCloseReport | null {
    return this.#checkpoint === undefined
      ? null
      : {
          checkpoint: {
            status: "discarded",
            reason: "superseded",
            directory: this.#checkpoint.selection.directory,
          },
        };
  }

  /** What closing now reports as released unsaved, without closing. */
  unsavedCloseReport(): EngineCloseReport | null {
    return (
      this.#releasedUnsaved ??
      (this.#checkpointSaveRefused ? this.#discardReport() : null)
    );
  }

  /** Verified source after startup: null for initial checkpointed analysis; undefined if disabled or unconfirmed. */
  checkpointRestore(): GhidraPackedProgram | null | undefined {
    if (this.#checkpoint === undefined || !this.#startupSucceeded())
      return undefined;
    return this.#checkpointRestore ?? null;
  }

  /** Read completion from the current attempt; no independent readiness flag. */
  #startupSucceeded(): boolean {
    const startup = this.#startupAttempt?.settlement;
    return startup?.status === "completed" && startup.value.ok;
  }

  /** True only after the authenticated startup handshake has completed. */
  isReady(): boolean {
    return (
      this.#startupSucceeded() &&
      this.#socket !== undefined &&
      !this.#socket.destroyed &&
      !this.#closing &&
      this.#closePromise === undefined
    );
  }

  #cleanupError(cause: unknown): AnalysisError {
    if (cause instanceof AnalysisError && cause.cleanupIncomplete)
      return this.#retainCleanupFailure(cause);
    const carried = isGhidraCleanupCarrier(cause)
      ? cause.cleanupFailure
      : undefined;
    const failure = new ProviderCleanupError(
      "ghidra",
      [
        ...(this.#process === undefined ? [] : ["ghidra-process"]),
        ...(cause instanceof ArtifactReaderFailure
          ? (cause.cleanup?.resources ?? [])
          : []),
        ...this.#fileResources.cleanupResources,
        ...(this.#checkpoint?.cleanupResources ?? []),
        ...[this.#runtimeRoot, this.#socketRoot].flatMap((root) =>
          root === undefined ? [] : [root.path],
        ),
      ],
      {
        reason: errorMessage(cause),
        diagnostics: this.#diagnostics(),
        // A cause such as a checkpoint refusal stays primary; cleanup that
        // also failed after it is reported beside it, its resources above.
        ...(carried === undefined
          ? {}
          : { carried_cleanup_failure: projectAnalysisError(carried) }),
      },
      {
        cause,
        ...(cause instanceof GhidraCheckpointSupersededError
          ? {
              remediationAction:
                "Another REA session saved this target's Ghidra checkpoint first, so this session's Program edits were not saved and the current checkpoint is unchanged. Closing the target again discards those edits and releases the session; then reopen the target and reapply them.",
            }
          : cause instanceof GhidraCheckpointBusyError
            ? {
                remediationAction: ghidraCheckpointSaveWaitRecovery(cause.wait),
                limit: ghidraCheckpointSaveWaitLimit(cause.wait),
              }
            : {}),
      },
    );
    return this.#retainCleanupFailure(failure);
  }

  async #startupFailure(
    primary: GhidraSessionError,
    deadline?: ProviderStartupDeadline,
  ): Promise<Result<never, GhidraSessionError>> {
    const finalization = deadline?.finalize();
    await this.#drainOutputBounded(
      finalization?.signal,
      finalization?.deadline.remainingMs(),
    );
    const refreshed = this.#failure(
      primary.kind,
      primary.message,
      primary.cause,
      {
        ...(primary.cancellation === undefined
          ? {}
          : { cancellation: primary.cancellation }),
        ...(primary.timeoutMs === undefined
          ? {}
          : { timeoutMs: primary.timeoutMs }),
        ...(primary.remoteCode === undefined
          ? {}
          : { remoteCode: primary.remoteCode }),
      },
    );
    primary = await this.#withMemoryCgroupEvidence(
      primary.withDiagnostics(refreshed.diagnostics, refreshed.message),
    );
    try {
      await this.#cleanup();
      return err(primary);
    } catch (cause: unknown) {
      return err(primary.withCleanupFailure(this.#cleanupError(cause)));
    }
  }

  #requestClose(forceStop: boolean): Promise<void> {
    const starting = this.#startupAttempt;
    starting?.close();
    const previous = this.#closePromise;
    // Join an equal or stronger close. A forced stop requested during a
    // graceful close interrupts that close's outstanding bridge requests (a
    // stalled checkpoint or shutdown reply), then runs once it settles.
    if (previous !== undefined && (!forceStop || this.#closeForced))
      return previous;
    if (previous !== undefined) {
      const escalation = this.#failure(
        "process",
        "Ghidra close escalated to a forced stop",
      );
      this.#closeEscalation?.abort(escalation);
      this.#failAll(escalation);
    }
    this.#closeForced = forceStop;
    const escalation = forceStop ? undefined : new AbortController();
    if (escalation !== undefined) this.#closeEscalation = escalation;
    const attempt: Promise<void> = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.#close(starting, forceStop, escalation?.signal))
      .finally(() => {
        if (this.#closeEscalation === escalation)
          this.#closeEscalation = undefined;
        if (this.#closePromise === attempt) {
          this.#closePromise = undefined;
          this.#closeForced = false;
        }
      });
    this.#closePromise = attempt;
    return attempt;
  }

  #stopAfterActiveCancellation(): Promise<Result<null, AnalysisError>> {
    return this.#requestClose(true).then(
      () => ok(null),
      (cause: unknown) => {
        this.#logger.error(
          { error: errorMessage(cause) },
          "Ghidra cleanup after active request cancellation failed",
        );
        return err(this.#cleanupError(cause));
      },
    );
  }

  #retainCleanupFailure<Failure extends AnalysisError>(
    failure: Failure,
  ): Failure {
    const client = this;
    failure.bindCleanupResourceOwner({
      get cleanupResources() {
        return [
          ...(client.#process === undefined ? [] : ["ghidra-process"]),
          ...client.#fileResources.cleanupResources,
          ...(client.#checkpoint?.cleanupResources ?? []),
          ...[client.#runtimeRoot, client.#socketRoot].flatMap((root) =>
            root === undefined ? [] : [root.path],
          ),
        ];
      },
    });
    return this.#cleanupRelease.bind(failure);
  }

  /** Observed failures that prevent a retained session from being reused. */
  operationHealthSnapshot(): ProviderOperationHealth | undefined {
    const exit = this.#process?.observedExit();
    const state =
      exit !== undefined
        ? "exited"
        : this.#socket?.destroyed === true
          ? "unreachable"
          : !this.#startupSucceeded() &&
              (this.#startupAttempt === undefined ||
                this.#startupAttempt.settled) &&
              this.#hasOwnedResources()
            ? "unknown"
            : undefined;
    if (state === undefined) return undefined;
    return {
      state,
      stage: null,
      retryAction: providerRetryAction(state),
      exitCode: exit?.code ?? null,
      requests: [],
    };
  }

  /** Latest bounded local diagnostics, with bearer material redacted. */
  diagnostics(): Readonly<Record<string, JsonValue>> {
    return structuredClone(this.#diagnostics());
  }

  /** Latest token-verified launcher lineage for the active run. */
  runtimeLineage() {
    return this.#lineage.snapshot();
  }

  async #start(signal: AbortSignal): Promise<GhidraStartResult> {
    if (signal.aborted) return err(this.#startupWaitCancellation(signal));
    if (this.#hasOwnedResources())
      return err(this.#failure("protocol", "Ghidra client is already started"));
    this.#lastDiagnostics = {};
    this.#processSnapshot = undefined;
    this.#startupOutputCheckpoint = undefined;
    this.#activeOutputCheckpoint = undefined;
    this.#outputDrainPromise = undefined;
    this.#outputDrainIncomplete = false;
    const startupTimeout = this.#readStartupTimeout();
    if (!startupTimeout.ok)
      return err(
        this.#failure(
          "admission",
          startupTimeout.error.message,
          startupTimeout.error,
          { configurationFailure: startupTimeout.error },
        ),
      );
    const deadline = new ProviderStartupDeadline(startupTimeout.value, signal, {
      finalizeMs: OUTPUT_DRAIN_MS,
    });
    let outcome: GhidraStartResult | undefined;
    try {
      return (outcome = await deadline.finishStartup(
        () => this.#startWithin(deadline),
        () => this.#startupInterrupted(deadline),
      ));
    } catch (cause: unknown) {
      if (cause instanceof GhidraSessionError) return (outcome = err(cause));
      throw cause;
    } finally {
      deadline.dispose();
      const status = this.#runStatus;
      this.#runStatus = undefined;
      if (status !== undefined) {
        if (outcome?.ok === true) {
          const completedProgramSha256 =
            this.#checkpoint?.observation.source?.sha256;
          await status.finish(
            "ready",
            completedProgramSha256 === undefined
              ? {}
              : { completedProgramSha256 },
          );
        } else {
          const failureKind = outcome?.error.kind ?? "unexpected";
          await status.finish(
            failureKind === "cancelled" ? "cancelled" : "failed",
            { failureKind },
          );
        }
      }
    }
  }

  /** Every retained cleanup capability blocks replacement by a new startup. */
  #hasOwnedResources(): boolean {
    return (
      this.#process !== undefined ||
      this.#launch !== undefined ||
      this.#socket !== undefined ||
      this.#runtimeRoot !== undefined ||
      this.#socketRoot !== undefined ||
      this.#fileResources.hasPending ||
      this.#checkpoint?.hasResources === true
    );
  }

  async #startWithin(
    deadline: ProviderStartupDeadline,
  ): Promise<GhidraStartResult> {
    // Admit the bridge ceilings before acquiring anything: an invalid launch
    // seed is a configuration refusal, not a failure after Ghidra started.
    // The admitted ceilings are kept for this session's cleanup requests.
    const limits = this.#wire.admitSessionLimits();
    if (!limits.ok) return limits;
    let packedProgram: GhidraPackedProgram | undefined;
    let queueAttempt:
      | import("./GhidraCheckpoint.js").GhidraQueueAttempt
      | undefined;
    try {
      const runId = (this.#runId = this.#options.runId ?? randomUUID());
      packedProgram = await this.#checkpoint?.admit(runId, deadline.signal);
      this.#checkpointRestore = packedProgram;
      try {
        queueAttempt = await this.#checkpoint?.beginQueueAttempt(
          runId,
          deadline.signal,
        );
      } catch (cause: unknown) {
        // Reusing a completed Program does not require new queue storage.
        if (
          packedProgram === undefined ||
          packedProgram.queue !== undefined ||
          deadline.signal.aborted
        )
          throw cause;
        this.#logger.debug(
          { error: errorMessage(cause) },
          "Ghidra cache replay receipt unavailable",
        );
      }
      if (queueAttempt !== undefined) {
        this.#runStatus = new GhidraRunStatus(
          queueAttempt.directory,
          runId,
          packedProgram,
          this.#fileResources,
          (cause) =>
            this.#logger.debug(
              { error: errorMessage(cause) },
              "Ghidra progress receipt unavailable",
            ),
        );
        await this.#runStatus.start();
      }
    } catch (cause: unknown) {
      return this.#startupFailure(
        deadline.signal.aborted
          ? this.#interruptionFailure(deadline, cause)
          : this.#failure(
              "checkpoint",
              cause instanceof Error
                ? cause.message
                : "Ghidra checkpoint admission failed",
              cause,
            ),
        deadline,
      );
    }
    try {
      this.#runtimeRoot = await PrivateRuntimeRoot.create({
        parent: SESSION_ROOT,
        prefix: "rea-ghidra-",
        platform: this.#options.platform,
      });
    } catch (cause: unknown) {
      return this.#startupFailure(
        this.#failure("start", "Ghidra runtime root creation failed", cause),
        deadline,
      );
    }
    if (deadline.signal.aborted) return this.#startupInterrupted(deadline);
    let endpoint: GhidraEndpoint;
    try {
      const allocated = await createGhidraEndpoint(
        this.#runtimeRoot.path,
        this.#options.transport,
        this.#options.platform,
      );
      endpoint = allocated.endpoint;
      this.#socketRoot = allocated.socketRoot;
      this.#endpointPath = endpoint.path;
    } catch (cause: unknown) {
      const failure = this.#failure(
        "start",
        "Ghidra private endpoint allocation failed",
        cause,
      );
      return this.#startupFailure(failure, deadline);
    }
    try {
      const snapshot = await createGhidraTargetSnapshot(
        this.#options.targetPath,
        this.#runtimeRoot.path,
        this.#options.targetSha256,
        {
          signal: deadline.signal,
          platform: this.#options.platform,
          resourceScope: this.#fileResources,
        },
      );
      this.#snapshotPath = snapshot.path;
      this.#targetAdmission = snapshot.admission;
    } catch (cause: unknown) {
      const failure =
        cause instanceof ArtifactReaderFailure && cause.reason === "cancelled"
          ? this.#interruptionFailure(
              deadline,
              artifactFileCancellationCause(cause),
            )
          : this.#failure(
              "start",
              "Ghidra target snapshot failed admission",
              cause,
            );
      // Snapshot finalization has settled and no launcher exists yet. Preserve
      // its producer outcome rather than reclassifying from a later deadline.
      return this.#startupFailure(failure);
    }
    if (deadline.signal.aborted) return this.#startupInterrupted(deadline);
    this.#token = randomBytes(32).toString("hex");
    this.#authenticationTokens.add(this.#token);
    this.#lineage.reset();
    this.#memoryCgroupBaseline = await this.#readMemoryCgroup();
    const launched = await this.#options.launcher
      .launch(
        {
          runtimeRoot: this.#runtimeRoot.path,
          transport: endpoint.transport,
          endpointPath: endpoint.path,
          token: this.#token,
          runId: this.#runId,
          targetPath: this.#snapshotPath,
          targetSha256: this.#options.targetSha256,
          providerVersion: this.#options.providerVersion,
          profileDigest: this.#options.profileDigest,
          ...(packedProgram === undefined ? {} : { packedProgram }),
          ...(queueAttempt === undefined ? {} : { queueAttempt }),
        },
        { signal: deadline.signal, resourceScope: this.#fileResources },
      )
      .catch((cause: unknown) =>
        err(this.#failure("start", "Ghidra launcher failed", cause)),
      );
    if (!launched.ok) {
      const partialLaunch =
        launched.error instanceof GhidraLaunchError
          ? launched.error.partialLaunch
          : undefined;
      if (partialLaunch !== undefined) {
        this.#launch = partialLaunch;
        this.#process = new ProviderProcessSupervisor(partialLaunch, {
          maxDiagnosticBytes: GHIDRA_PROCESS_DIAGNOSTIC_BYTES,
          runtime: "jvm",
          onDiagnostic: (event) => this.#onProcessDiagnostic(event),
        });
        this.#startupOutputCheckpoint = this.#process.checkpointOutput();
      }
      const producerFailure =
        launched.error instanceof AnalysisCancelledError
          ? launched.error
          : launched.error instanceof GhidraLaunchError
            ? launched.error.primaryFailure
            : undefined;
      // A save by another session after admission removes the packed file
      // this launch was restoring; report that instead of the missing file.
      // Only a failed restore can be explained that way: any other launch
      // failure keeps its own cause, output and diagnostics.
      // A failed manifest read is not an explanation. Keep the launch error
      // primary and retain that read, including a descriptor close that
      // failed after the bytes were read, so a later cleanup retry cannot
      // drop the reason.
      let manifestReadFailure: unknown;
      const superseded =
        packedProgram === undefined ||
        producerFailure instanceof AnalysisCancelledError ||
        !(
          launched.error instanceof GhidraLaunchError &&
          launched.error.checkpointRestoreFailed
        )
          ? undefined
          : await this.#checkpoint
              ?.supersededRestore(deadline.signal)
              .catch((cause: unknown) => {
                manifestReadFailure = cause;
                return undefined;
              });
      // The explanation replaces the launch outcome, not its cleanup: the
      // launcher's retained restore cleanup failure travels on the refusal.
      if (superseded !== undefined && isGhidraCleanupCarrier(launched.error))
        superseded.cleanupFailure ??= launched.error.cleanupFailure;
      const failure =
        producerFailure instanceof AnalysisCancelledError
          ? this.#interruptionFailure(deadline, launched.error, {
              reason: producerFailure.cause,
            })
          : superseded !== undefined
            ? this.#failure("checkpoint", superseded.message, superseded)
            : launched.error instanceof GhidraSessionError
              ? launched.error
              : this.#failure("start", launched.error.message, launched.error);
      const readError =
        manifestReadFailure instanceof AnalysisError
          ? manifestReadFailure
          : manifestReadFailure === undefined
            ? undefined
            : new ProviderAdapterError("ghidra", "resolve_analysis_profile", {
                ...(manifestReadFailure instanceof Error
                  ? { cause: manifestReadFailure }
                  : {}),
                diagnostics: {
                  reason:
                    manifestReadFailure instanceof Error
                      ? manifestReadFailure.message
                      : "Ghidra checkpoint manifest read failed",
                },
              });
      // Cleanup ownership caches the startup attempt until close. A read
      // that failed without owning a handle is only a secondary fact, so
      // the next start can try again.
      const reported =
        readError === undefined
          ? failure
          : readError.cleanupIncomplete
            ? failure.withCleanupFailure(readError)
            : failure.retainSecondaryFailure(readError);
      return this.#startupFailure(reported, deadline);
    }
    this.#launch = launched.value;
    this.#process = new ProviderProcessSupervisor(launched.value, {
      maxDiagnosticBytes: GHIDRA_PROCESS_DIAGNOSTIC_BYTES,
      runtime: "jvm",
      onDiagnostic: (event) => this.#onProcessDiagnostic(event),
    });
    this.#startupOutputCheckpoint = this.#process.checkpointOutput();
    const completed = await this.#connectAndHandshake(endpoint, deadline);
    if (!completed.ok) return this.#startupFailure(completed.error, deadline);
    try {
      await this.#lineage.observe(this.#launch);
    } catch (cause: unknown) {
      return this.#startupFailure(
        this.#failure(
          "start",
          "Ghidra process lineage observation failed",
          cause,
        ),
        deadline,
      );
    }
    if (deadline.signal.aborted) return this.#startupInterrupted(deadline);
    if (
      this.#checkpoint !== undefined &&
      (packedProgram === undefined || packedProgram.queue !== undefined)
    ) {
      try {
        await this.#saveCheckpoint(true, deadline.signal);
      } catch (cause: unknown) {
        return this.#startupFailure(
          deadline.signal.aborted
            ? this.#interruptionFailure(deadline, cause)
            : this.#failure(
                "checkpoint",
                cause instanceof GhidraCheckpointSupersededError ||
                  cause instanceof GhidraCheckpointBusyError
                  ? cause.message
                  : "Initial Ghidra checkpoint could not be saved; check REA_GHIDRA_CHECKPOINT_DIR and reopen the target",
                cause,
              ),
          deadline,
        );
      }
    }
    this.#startupOutputCheckpoint = undefined;
    this.#requestQueue.reopen();
    return completed;
  }

  /**
   * Save once at startup and after changes, retaining a failed publication
   * for retry. `leaseSignal` ends only the wait for another session's lease.
   */
  async #saveCheckpoint(
    force: boolean,
    signal?: AbortSignal,
    leaseSignal: AbortSignal | undefined = signal,
  ): Promise<void> {
    const owner = this.#checkpoint;
    const runtime = this.#runtimeRoot;
    if (owner === undefined || runtime === undefined) return;
    await this.#finishCheckpointStaging(signal, leaseSignal);
    const path = join(runtime.path, `checkpoint-${randomUUID()}.gzf`);
    // Checkpoints run at startup and during close, so they use the session's
    // admitted ceilings rather than the current settings.
    const limits = this.#wire.sessionLimits();
    const saved = await this.#wire.request(
      "checkpoint_program",
      { path, force },
      {
        ...(signal === undefined ? {} : { signal }),
        ...(limits === undefined ? {} : { limits }),
      },
    );
    if (!saved.ok) {
      if (saved.error.kind === "remote")
        return this.#discardCheckpoint(path, saved.error, signal);
      throw saved.error;
    }
    const parsed = z
      .discriminatedUnion("saved", [
        z.object({ saved: z.literal(false) }).strict(),
        z.object({ saved: z.literal(true), path: z.literal(path) }).strict(),
      ])
      .safeParse(saved.value);
    if (!parsed.success)
      return this.#discardCheckpoint(
        path,
        this.#failure(
          "protocol",
          "Ghidra checkpoint acknowledgement is invalid",
          parsed.error,
        ),
        signal,
      );
    if (!parsed.data.saved) return;
    this.#checkpointStaging = { path, disposition: "publish" };
    await this.#finishCheckpointStaging(signal, leaseSignal);
  }

  /** An acknowledged failed export is owned but is not a valid checkpoint. */
  async #discardCheckpoint(
    path: string,
    failure: GhidraSessionError,
    signal?: AbortSignal,
  ): Promise<never> {
    this.#checkpointStaging = { path, disposition: "discard" };
    try {
      await this.#finishCheckpointStaging(signal);
    } catch (cause: unknown) {
      const cleanup = this.#retainCleanupFailure(
        new ProviderCleanupError(
          "ghidra",
          [path],
          {
            reason:
              "A failed Ghidra checkpoint export left a partial file; close the target to retry its cleanup before another save.",
            diagnostics: this.#diagnostics(),
          },
          { cause },
        ),
      );
      throw failure.withCleanupFailure(cleanup);
    }
    throw failure;
  }

  async #finishCheckpointStaging(
    signal?: AbortSignal,
    leaseSignal: AbortSignal | undefined = signal,
  ): Promise<void> {
    const staged = this.#checkpointStaging;
    if (staged === undefined) return;
    if (staged.disposition === "publish") {
      if (this.#checkpoint === undefined)
        throw this.#failure(
          "protocol",
          "Checkpoint publication owner is missing",
        );
      try {
        await this.#checkpoint.publish(staged.path, signal, leaseSignal);
      } catch (cause: unknown) {
        // Any refusal is permanent for this generation, so the staged file is
        // discarded; only refused edits are reported as released unsaved.
        if (cause instanceof GhidraCheckpointSupersededError) {
          this.#checkpointStaging = {
            path: staged.path,
            disposition: "discard",
          };
          if (cause.refusesEdits) this.#checkpointSaveRefused = true;
        }
        throw cause;
      }
    }
    await rm(staged.path, { force: true });
    this.#checkpointStaging = undefined;
  }

  async #connectAndHandshake(
    endpoint: GhidraEndpoint,
    deadline: ProviderStartupDeadline,
  ): Promise<GhidraStartResult> {
    // Retry only a dropped loopback transport, never identity or protocol failures.
    for (let attempt = 0; ; attempt += 1) {
      const connected = await this.#connect(endpoint, deadline);
      if (!connected.ok) return connected;
      const completed = await completeGhidraStartupHandshake({
        deadline,
        request: (method, params, requestOptions) =>
          this.#wire.request(method, params, requestOptions),
        parseSessionInfo: (value) => this.#parseSessionInfo(value),
        failure: this.#failure,
        startupTimeoutMs: deadline.timeoutMs,
      });
      if (
        completed.ok ||
        completed.error.kind !== "process" ||
        endpoint.transport !== "authenticated-loopback-tcp" ||
        attempt >= 2 ||
        deadline.signal.aborted ||
        this.#closing ||
        this.#process?.observedExit() !== undefined
      )
        return completed;
      this.#detachSocket?.();
      this.#detachSocket = undefined;
      this.#socket?.destroy();
      this.#socket = undefined;
      this.#replies.reset();
    }
  }

  async #connect(
    endpoint: GhidraEndpoint,
    deadline: ProviderStartupDeadline,
  ): Promise<Result<undefined, GhidraSessionError>> {
    const connected = await connectGhidraSocket({
      endpoint,
      deadline,
      resourceScope: this.#fileResources,
      failure: this.#failure,
      isClosed: () => this.#closing,
      processExited: () => this.#process?.observedExit() !== undefined,
      startupTimeoutMs: deadline.timeoutMs,
      handlers: {
        data: this.#onSocketData,
        end: this.#onSocketEnd,
        error: this.#onSocketError,
        close: this.#onSocketClose,
      },
    });
    if (!connected.ok) return connected;
    this.#socket = connected.value.socket;
    this.#detachSocket = connected.value.detach;
    return ok(undefined);
  }

  #parseSessionInfo(value: JsonValue) {
    const runId = this.#runId;
    if (runId === undefined)
      return err(this.#failure("protocol", "Ghidra run identity is missing"));
    const parsed = parseGhidraSessionInfo(value, {
      runId,
      expectedReadOnly:
        this.#options.existingProject === true ||
        this.#options.transport === "authenticated-loopback-tcp",
      expectedExistingProject: this.#options.existingProject === true,
      providerVersion: this.#options.providerVersion,
      profileDigest: this.#options.profileDigest,
      targetSha256: this.#options.targetSha256,
      ...(this.#options.expectedLanguageId === undefined
        ? {}
        : { expectedLanguageId: this.#options.expectedLanguageId }),
      ...(this.#options.expectedCompilerSpecId === undefined
        ? {}
        : { expectedCompilerSpecId: this.#options.expectedCompilerSpecId }),
      ...(this.#options.expectedImageBase === undefined
        ? {}
        : { expectedImageBase: this.#options.expectedImageBase }),
    });
    if (parsed.ok) return parsed;
    return err(
      this.#failure(
        "protocol",
        "Ghidra bridge handshake is invalid",
        parsed.error,
      ),
    );
  }

  async #close(
    starting: GhidraStartupAttempt | undefined,
    forceStop: boolean,
    escalation?: AbortSignal,
  ): Promise<void> {
    try {
      await starting?.promise.catch(() => undefined);
      await this.#cleanup(forceStop, escalation);
    } finally {
      if (
        this.#startupAttempt === starting &&
        (forceStop || this.#socket === undefined || this.#socket.destroyed)
      )
        this.#startupAttempt = undefined;
    }
  }

  /** `escalation` aborts a graceful close's lease wait when a forced stop follows. */
  async #cleanup(forceStop = false, escalation?: AbortSignal): Promise<void> {
    this.#closing = true;
    this.#readAheadCancellation.stop();
    let forcedStopFailure: { readonly cause: unknown } | undefined;
    try {
      this.#requestQueue.failQueued(
        this.#failure("process", "Ghidra session closed"),
      );
      if (
        !forceStop &&
        this.#startupSucceeded() &&
        this.#checkpoint !== undefined &&
        !this.#checkpointSaveRefused &&
        this.#socket !== undefined &&
        !this.#socket.destroyed
      ) {
        try {
          await this.#saveCheckpoint(false, undefined, escalation);
        } catch (cause: unknown) {
          this.#requestQueue.reopen();
          throw cause;
        }
      }
      const socket = this.#socket;
      if (!forceStop && socket !== undefined && !socket.destroyed) {
        const limits = this.#wire.sessionLimits();
        const shutdown = await this.#wire
          .request(
            "shutdown",
            {},
            {
              timeoutMs: SHUTDOWN_TIMEOUT_MS,
              ...(limits === undefined ? {} : { limits }),
            },
          )
          .catch((cause: unknown) =>
            err(
              this.#failure("process", "Ghidra shutdown request failed", cause),
            ),
          );
        if (!shutdown.ok || !isGhidraShutdownAcknowledgement(shutdown.value))
          this.#logger.warn(
            {
              status: shutdown.ok ? "invalid-acknowledgement" : "failed",
              ...(shutdown.ok
                ? {}
                : {
                    kind: shutdown.error.kind,
                    message: shutdown.error.message,
                    diagnostics: shutdown.error.diagnostics,
                  }),
            },
            "Ghidra bridge shutdown was not confirmed",
          );
      }
      this.#failAll(this.#failure("process", "Ghidra session closed"));
      this.#detachSocket?.();
      this.#detachSocket = undefined;
      socket?.destroy();
      this.#socket = undefined;
      if (this.#process !== undefined) {
        await this.#process.waitForExit(500);
        this.#processSnapshot = this.#process.snapshot();
        const stopped = await this.#process.stop();
        this.#processSnapshot = this.#process.snapshot();
        if (stopped.status === "incomplete") {
          this.#options.onDiagnostic?.({
            type: "cleanup-incomplete",
            reason: stopped.reason,
          });
          this.#logger.warn(
            { reason: stopped.reason },
            "Ghidra process cleanup failed closed",
          );
          // Keep the supervisor and private files available for a later close.
          // A still-live JVM can recreate files if its runtime is removed here.
          throw this.#failure(
            "process",
            `Ghidra process cleanup was incomplete: ${stopped.reason}`,
          );
        }
      }
      // The JVM holding the edits has stopped: they are released now.
      if (this.#checkpointSaveRefused) {
        this.#releasedUnsaved = this.#discardReport() ?? undefined;
        this.#checkpointSaveRefused = false;
      }
      this.#lastDiagnostics = this.#diagnostics();
      this.#process = undefined;
      this.#launch = undefined;
      await this.#checkpoint?.close();
      await this.#fileResources.retryCleanup();
      try {
        await this.#removeRuntimeRoots();
      } catch (cause: unknown) {
        if (forceStop) forcedStopFailure = { cause };
        else throw cause;
      }
      this.#snapshotPath = undefined;
      this.#checkpointStaging = undefined;
      this.#checkpointSaveRefused = false;
      this.#checkpointRestore = undefined;
      this.#endpointPath = undefined;
      this.#token = undefined;
      this.#runId = undefined;
      this.#replies.reset();
      if (forcedStopFailure !== undefined) throw forcedStopFailure.cause;
      this.#cleanupRelease.confirm();
      this.#cleanupRelease = new AnalysisCleanupRelease();
    } finally {
      this.#closing = false;
    }
  }

  /**
   * Remove the runtime and socket roots, keeping each one that could not be
   * removed so a later close retries it rather than reporting success.
   */
  async #removeRuntimeRoots(): Promise<void> {
    const roots = [
      {
        root: this.#runtimeRoot,
        release: () => (this.#runtimeRoot = undefined),
      },
      { root: this.#socketRoot, release: () => (this.#socketRoot = undefined) },
    ];
    const leftovers: { readonly path: string; readonly reason: string }[] = [];
    let firstCause: unknown;
    for (const { root, release } of roots) {
      if (root === undefined) continue;
      try {
        await root.close();
        release();
      } catch (cause: unknown) {
        firstCause ??= cause;
        leftovers.push({
          path: root.path,
          reason: errorMessage(cause),
        });
      }
    }
    if (leftovers.length > 0) {
      const failure = new ProviderCleanupError(
        "ghidra",
        leftovers.map(({ path }) => path),
        {
          reason:
            "Ghidra's private runtime directory could not be removed; it is retained for a later close.",
          leftover_paths: leftovers.map(({ path }) => path),
          failures: leftovers.map(({ path, reason }) => `${path}: ${reason}`),
        },
        { cause: firstCause },
      );
      this.#retainCleanupFailure(failure);
      throw failure;
    }
  }

  #redactAuthentication(value: string, incomplete = false): string {
    return redactExplicitText(value, [...this.#authenticationTokens], {
      cutOff: incomplete,
    });
  }

  #onProcessDiagnostic(event: ProviderProcessDiagnostic): void {
    if (event.type === "output") {
      this.#options.onDiagnostic?.({
        type: "launcher-output",
        stream: event.stream,
        bytes: event.bytes,
        totalBytes: event.totalBytes,
      });
      return;
    }
    if (event.type === "error") {
      this.#logger.warn(
        { message: event.message },
        "Ghidra process emitted an error",
      );
      return;
    }
    this.#processSnapshot = event.snapshot;
    if (event.type === "output-close") return;
    this.#options.onDiagnostic?.({
      type: "launcher-exit",
      code: event.code,
      signal: event.signal,
    });
    if (!this.#closing)
      this.#failAll(this.#failure("process", "Ghidra process exited"));
  }

  #remoteFailure(failure: GhidraRemoteError): GhidraSessionError {
    return this.#failure("remote", failure.message, failure, {
      remoteCode: failure.code,
    });
  }

  #abortReplyStream(failure: JsonLineBridgeFailure): void {
    switch (failure.kind) {
      case "reply_oversize": {
        const oversize = bridgeReplyOversizeError(
          "Ghidra",
          this.#wire.replyLimit(),
          failure.observedBytes,
        );
        this.#abortProtocol(oversize.message, oversize);
        return;
      }
      case "utf8":
        this.#abortProtocol(
          "Ghidra bridge response is not valid UTF-8",
          failure.cause,
        );
        return;
      case "envelope":
        this.#abortProtocol(failure.cause.message, failure.cause);
        return;
      case "unknown_id":
        this.#abortProtocol("Ghidra returned an unknown response id");
        return;
      case "connection_rejected":
        this.#abortProtocol(
          `Ghidra rejected the connection: ${failure.cause.message}`,
          failure.cause,
        );
    }
  }

  #abortProtocol(message: string, cause?: Error): void {
    this.#readAheadCancellation.stop();
    const failure = this.#failure("protocol", message, cause);
    this.#requestQueue.failQueued(failure);
    this.#failAll(failure);
    this.#socket?.destroy();
  }

  #failAll(error: GhidraSessionError): void {
    this.#pending.failAll(() => err(error));
  }

  async #startupInterrupted(
    deadline: ProviderStartupDeadline,
  ): Promise<Result<never, GhidraSessionError>> {
    const failure = this.#interruptionFailure(deadline);
    return this.#startupFailure(failure, deadline);
  }

  #interruptionFailure(
    deadline: ProviderStartupDeadline,
    cause?: unknown,
    cancellation?: { readonly reason: unknown },
  ): GhidraSessionError {
    // A producer that cancelled while startup's deadline still ran reports
    // its own cancellation; once the deadline aborted, the deadline reports.
    if (cancellation !== undefined && !deadline.signal.aborted)
      return this.#failure("cancelled", "Ghidra startup was cancelled", cause, {
        cancellation,
      });
    if (deadline.signal.reason === OwnerCancellation.startupOwnerClosed)
      return this.#failure(
        "process",
        "Ghidra session closed during startup",
        cause,
      );
    return deadline.interruption === "cancelled"
      ? this.#failure("cancelled", "Ghidra startup was cancelled", cause, {
          cancellation: { reason: deadline.signal.reason },
        })
      : this.#failure("timeout", GHIDRA_STARTUP_DEADLINE_ELAPSED, cause, {
          timeoutMs: deadline.timeoutMs,
        });
  }

  #diagnostics(
    requestedScope: GhidraDiagnosticsScope = "session",
  ): Readonly<Record<string, JsonValue>> {
    // Startup errors still need launcher evidence. A request projection must
    // have both a completed handshake and its own active output checkpoint.
    const scope =
      requestedScope === "request" &&
      this.#startupSucceeded() &&
      this.#activeOutputCheckpoint !== undefined
        ? "request"
        : "session";
    const currentSnapshot = this.#process?.snapshot() ?? this.#processSnapshot;
    const snapshot: ProviderProcessSnapshot | undefined =
      this.#outputDrainIncomplete && currentSnapshot !== undefined
        ? {
            ...currentSnapshot,
            diagnosticTruncated: true,
            outputIncomplete: true,
          }
        : currentSnapshot;
    const checkpoint =
      scope === "request"
        ? this.#activeOutputCheckpoint
        : (this.#activeOutputCheckpoint ?? this.#startupOutputCheckpoint);
    const scoped =
      checkpoint === undefined
        ? undefined
        : this.#process?.snapshotOutputSince(checkpoint);
    const failureOutput: JsonValue | undefined =
      scoped === undefined
        ? undefined
        : ghidraFailureOutput(scoped, this.#token, this.#outputDrainIncomplete);
    return {
      ...createGhidraDiagnostics({
        scope,
        targetPath: this.#options.targetPath,
        targetSha256: this.#options.targetSha256,
        ...(this.#targetAdmission === undefined
          ? {}
          : { targetAdmission: this.#targetAdmission }),
        transport: this.#options.transport,
        providerVersion: this.#options.providerVersion,
        profileDigest: this.#options.profileDigest,
        ...(this.#runId === undefined ? {} : { runId: this.#runId }),
        ...(this.#runtimeRoot === undefined
          ? {}
          : { runtimeRoot: this.#runtimeRoot.path }),
        ...(this.#socketRoot === undefined
          ? {}
          : { socketRoot: this.#socketRoot.path }),
        ...(this.#endpointPath === undefined
          ? {}
          : { endpointPath: this.#endpointPath }),
        ...(this.#launch === undefined ? {} : { launch: this.#launch }),
        ...(snapshot === undefined ? {} : { snapshot }),
        ...(this.#token === undefined ? {} : { token: this.#token }),
        previous: this.#lastDiagnostics,
        ...(failureOutput === undefined
          ? {}
          : { failure_output: failureOutput }),
      }),
      ...(this.#checkpoint === undefined
        ? {}
        : { checkpoint: this.#checkpoint.observation }),
    };
  }

  #refreshProcessFailure(
    failure: GhidraSessionError,
    owner: ProviderProcessSupervisor | undefined,
    checkpoint: ProviderProcessOutputCheckpoint | undefined,
    token: string | undefined,
    drainIncomplete: boolean,
  ): GhidraSessionError {
    if (owner === undefined || checkpoint === undefined) return failure;
    const snapshot = owner.snapshot();
    const scoped = owner.snapshotOutputSince(checkpoint);
    const incomplete = drainIncomplete || !scoped.complete;
    return failure.withDiagnostics({
      ...failure.diagnostics,
      exit_code: snapshot.exitCode ?? null,
      exit_signal: snapshot.signal ?? null,
      stop_requested: snapshot.stopRequested === true,
      diagnostic_truncated: snapshot.diagnosticTruncated === true || incomplete,
      output_incomplete: snapshot.outputIncomplete === true || drainIncomplete,
      stdout: ghidraDiagnosticStream(snapshot.stdout, token),
      stderr: ghidraDiagnosticStream(snapshot.stderr, token),
      failure_output: ghidraFailureOutput(scoped, token, drainIncomplete),
    });
  }

  /**
   * Optional diagnostic sampling, outside the scope's admission gate: a
   * pending owner must not mask the provider failure being explained. The
   * scope still tracks the read, so session cleanup joins it and reports a
   * failed close it retains.
   */
  #readMemoryCgroup(): Promise<LinuxCgroupMemoryState | undefined> {
    return this.#fileResources.track(() =>
      (this.#options.readMemoryCgroup ?? readLinuxCgroupMemoryState)({
        retainFailedClose: (path, handle) =>
          this.#fileResources.retain({
            kind: "file-handle",
            resource: path,
            handle,
          }),
      }),
    );
  }

  /**
   * Compare REA's memory cgroup with its pre-launch observation once Ghidra is
   * known to have died by SIGKILL, so a kernel OOM kill becomes evidence.
   */
  async #withMemoryCgroupEvidence(
    failure: GhidraSessionError,
  ): Promise<GhidraSessionError> {
    const before = this.#memoryCgroupBaseline;
    if (
      before === undefined ||
      failure.diagnostics.exit_signal !== "SIGKILL" ||
      failure.diagnostics.stop_requested !== false
    )
      return failure;
    const after = await this.#readMemoryCgroup();
    if (after === undefined || after.path !== before.path) return failure;
    return failure.withDiagnostics({
      ...failure.diagnostics,
      memory_cgroup: {
        path: after.path,
        oom_kill_before: before.oomKills,
        oom_kill_after: after.oomKills,
        memory_max: after.memoryMax,
      },
    });
  }

  #drainOutputBounded(
    signal?: AbortSignal,
    budgetMs = OUTPUT_DRAIN_MS,
  ): Promise<boolean> {
    if (this.#outputDrainPromise !== undefined) return this.#outputDrainPromise;
    const process = this.#process;
    if (process === undefined) return Promise.resolve(true);
    const pending = process
      .waitForOutputClose(budgetMs, signal)
      .then((closed) => {
        if (this.#process !== process) return;
        if (!closed) this.#outputDrainIncomplete = true;
        const snapshot = process.snapshot();
        this.#processSnapshot = this.#outputDrainIncomplete
          ? { ...snapshot, diagnosticTruncated: true, outputIncomplete: true }
          : snapshot;
        return closed;
      });
    this.#outputDrainPromise = pending.then((closed) => closed ?? false);
    return this.#outputDrainPromise;
  }
}
