import { GhidraAdmissionError } from "./GhidraAdmissionError.js";
import {
  intelHexSnapshotFailure,
  prepareGhidraIntelHexSnapshot,
} from "./GhidraIntelHexSnapshot.js";
import {
  attestGhidraIntelHexLoadImage,
  decodedMapMismatch,
} from "./GhidraIntelHexLoadImage.js";
import { parseGhidraInventoryResult } from "./GhidraInventoryValues.js";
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
  AnalysisArtifactChangedError,
} from "../domain/analysisErrorCore.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import type { JsonValue } from "../domain/jsonValue.js";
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
import type { AttachedLocalSocket } from "../process/LocalSocketConnection.js";
import {
  JsonLineBridgeReader,
  type JsonLineBridgeFailure,
} from "../process/JsonLineBridgeReader.js";
import { bridgeReplyFailure } from "../providers/bridgeReplyFailure.js";
import { BridgeStartupCoordinator } from "../providers/BridgeStartupCoordinator.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import {
  type BridgeRuntimeRoots,
  bridgeRuntimePaths,
  closeBridgeRuntimeRoots,
} from "../providers/BridgeRuntimeRoots.js";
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
import { DEFAULT_BRIDGE_MAX_REPLY } from "../config/bridgeMaxReplyBytes.js";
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
import {
  GhidraLaunchError,
  type GhidraLaunch,
  type GhidraLogPaths,
} from "./GhidraLauncher.js";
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
import {
  createGhidraTargetSnapshot,
  type GhidraTargetSnapshot as GhidraStagedTarget,
} from "./GhidraTargetSnapshot.js";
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
import { stageGhidraDebugCompanion } from "./GhidraDebugCompanion.js";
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
import {
  completeGhidraStartupHandshake,
  ghidraStartupTimeout,
} from "./GhidraClientStartup.js";
import { ghidraSessionRoot } from "./GhidraSessionRoot.js";
import { GhidraDiagnosticExport } from "./GhidraDiagnosticExport.js";
import {
  GhidraCheckpoint,
  GhidraCheckpointBusyError,
  GhidraCheckpointSupersededError,
  ghidraCheckpointKey,
  type GhidraPackedProgram,
} from "./GhidraCheckpoint.js";
import {
  ghidraCheckpointSaveWaitLimit,
  ghidraCheckpointSaveWaitRecovery,
} from "../config/ghidraCheckpointSaveWait.js";
import { errorMessage } from "../kernel/errorMessage.js";

const SHUTDOWN_TIMEOUT_MS = 10_000;
const OUTPUT_DRAIN_MS = 1_000;
const SESSION_ROOT = ghidraSessionRoot();

class GhidraDiagnosticExportError extends ProviderAdapterError {}

export type GhidraOperation =
  | GhidraInventoryOperation
  | GhidraFunctionOperation;

type GhidraToolCallOptions = Pick<
  GhidraRequestOptions,
  | "signal"
  | "decompileTimeoutSeconds"
  | "decompileMaxPayloadMiB"
  | "decompileReadAhead"
  | "valueFlowLimits"
> & { readonly progress?: ProgressReporter };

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
  #transport: AttachedLocalSocket | undefined;
  #launch: GhidraLaunch | undefined;
  #process: ProviderProcessSupervisor | undefined;
  readonly #roots: BridgeRuntimeRoots = { runtimeRoot: undefined };
  #endpointPath: string | undefined;
  #snapshotPath: string | undefined;
  #memoryCgroupBaseline: LinuxCgroupMemoryState | undefined;
  readonly #fileResources = new ArtifactResourceScope();
  readonly #checkpoint: GhidraCheckpoint | undefined;
  #checkpointStaging:
    | { readonly path: string; readonly disposition: "publish" | "discard" }
    | undefined;
  #checkpointRestore: GhidraPackedProgram | undefined;
  #checkpointSaveRefused = false;
  #releasedUnsaved: EngineCloseReport | undefined;
  #cleanupRelease = new AnalysisCleanupRelease();
  #targetAdmission: JsonValue | undefined;
  #importedSha256: string | undefined;
  #sourceSha256: string | undefined;
  #token: string | undefined;
  readonly #authenticationTokens = new Set<string>();
  #runId: string | undefined;
  #cancellationResets = 0;
  readonly #lineage = new ProviderRunLineage();
  #nextId = 1;
  #closing = false;
  #processSnapshot: ProviderProcessSnapshot | undefined;
  #startupOutputCheckpoint: ProviderProcessOutputCheckpoint | undefined;
  #activeOutputCheckpoint: ProviderProcessOutputCheckpoint | undefined;
  #outputDrainPromise: Promise<boolean> | undefined;
  #outputDrainIncomplete = false;
  #lastDiagnostics: Readonly<Record<string, JsonValue>> = {};
  #diagnosticExport: GhidraDiagnosticExport | undefined;
  #launchLogPaths: GhidraLogPaths | undefined;
  #launchOutputComplete = false;
  #exportOutcome:
    | { readonly path: string; readonly failure?: unknown }
    | undefined;
  readonly #startup = new BridgeStartupCoordinator<
    GhidraSessionInfo,
    GhidraSessionError,
    void
  >({
    runStartup: (signal) => this.#start(signal),
    beforeNewStartup: () => this.#repeatedElapsedStartup(),
    cancelWait: (signal) => this.#startupWaitCancellation(signal),
    blocksRestart: (failure) => failure.cleanupIncomplete,
    retainBlockedAttempt: true,
    onStartupFailure: (failure, { cleared }) => {
      if (!cleared) return;
      const { kind, timeoutMs, message } = failure;
      if (
        kind === "timeout" &&
        timeoutMs !== undefined &&
        message === GHIDRA_STARTUP_DEADLINE_ELAPSED
      )
        this.#elapsedStartup = { timeoutMs, failure };
      else if (kind !== "cancelled") this.#startupFailed = true;
    },
    onStartupRejection: (cause) => {
      this.#startupFailed = true;
      this.#logger.debug(
        { error: errorMessage(cause) },
        "Ghidra startup promise rejected during bookkeeping",
      );
    },
    afterClose: () => ({ kind: "retry" }),
    onCloseRejected: (cause) =>
      GhidraSessionError.create(
        "process",
        "Ghidra cleanup remains incomplete",
        this.#diagnostics(),
        { cause, cleanupFailure: this.#cleanupError(cause) },
      ),
  });
  #startupFailed = false;
  #elapsedStartup:
    | { readonly timeoutMs: number; readonly failure: GhidraSessionError }
    | undefined;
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
  readonly #onSocketError = (): void => {
    this.#failAll(this.#failure("process", "Ghidra bridge socket failed"));
  };
  readonly #onSocketClose = (): void => {
    if (this.#pending.size > 0)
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

  start(
    signal?: AbortSignal,
    progress?: ProgressReporter,
  ): Promise<GhidraStartResult> {
    if (progress !== undefined)
      return this.#withProgressHeartbeat(this.#startup.start(signal), {
        intervalMs: 10_000,
        signal,
        progress,
        createUpdate: (elapsedSeconds) => ({
          phase: "ghidra_startup",
          completed: 0,
          total: null,
          message: `Waiting for Ghidra startup (${String(elapsedSeconds)}s elapsed); import, auto-analysis and bridge readiness may still be pending`,
        }),
      });
    return this.#startup.start(signal);
  }

  #readStartupTimeout() {
    return readRuntimeSetting(
      () =>
        this.#options.readStartupTimeoutMs?.() ??
        this.#options.startupTimeoutMs,
    );
  }

  #repeatedElapsedStartup(): GhidraSessionError | undefined {
    const elapsed = this.#elapsedStartup;
    if (elapsed === undefined) return undefined;
    const current = this.#readStartupTimeout();
    if (current.ok && current.value === elapsed.timeoutMs)
      return elapsed.failure;
    this.#elapsedStartup = undefined;
    return undefined;
  }

  async #withProgressHeartbeat<Value>(
    pending: Promise<Value>,
    options: {
      readonly intervalMs: number;
      readonly signal: AbortSignal | undefined;
      readonly progress: ProgressReporter;
      readonly createUpdate: (elapsedSeconds: number) => ProgressUpdate;
    },
  ): Promise<Value> {
    const { intervalMs, signal, progress, createUpdate } = options;
    const startedAt = performance.now();
    let active = true;
    let reporting = false;
    const timer = setInterval(() => {
      if (!active || reporting || signal?.aborted) return;
      reporting = true;
      void Promise.resolve()
        .then(() => {
          if (!active || signal?.aborted) return;
          return progress.report(
            createUpdate(Math.floor((performance.now() - startedAt) / 1000)),
          );
        })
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

  async ping(
    options: GhidraRequestOptions = {},
  ): Promise<Result<GhidraSessionInfo, GhidraSessionError>> {
    const started = await this.start(options.signal);
    if (!started.ok) return started;
    const result = await this.#enqueue("ping", {}, options);
    if (!result.ok) return result;
    return this.#parseSessionInfo(result.value);
  }

  async callTool(
    operation: GhidraOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options: GhidraToolCallOptions = {},
  ): Promise<Result<JsonValue, GhidraSessionError>> {
    const started = await this.start(options.signal, options.progress);
    if (!started.ok) return started;
    return this.#callTool(operation, parameters, options);
  }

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
    options: GhidraToolCallOptions,
  ): Promise<Result<JsonValue, GhidraSessionError>> {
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
              onAdmitted: (_id: number, sent: number) =>
                this.#readAheadCancellation.admitted(sent, options.signal),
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
      if (carriesReadAhead) this.#readAheadCancellation.watch(options.signal);
    }
  }

  #abandonDecompileReadAhead(generation: number): Promise<void> {
    if (!this.isReady() || !this.#readAheadCancellation.owns(generation))
      return Promise.resolve();
    this.#wire.abandonReadAhead();
    return Promise.resolve();
  }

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
          this.#startup.activeClose !== undefined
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

  async close(): Promise<Result<EngineCloseReport | null, AnalysisError>> {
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

  unsavedCloseReport(): EngineCloseReport | null {
    return (
      this.#releasedUnsaved ??
      (this.#checkpointSaveRefused ? this.#discardReport() : null)
    );
  }

  checkpointRestore(): GhidraPackedProgram | null | undefined {
    if (this.#checkpoint === undefined || !this.#startup.startupSucceeded)
      return undefined;
    return this.#checkpointRestore ?? null;
  }

  isReady(): boolean {
    return (
      this.#startup.startupSucceeded &&
      this.#socket !== undefined &&
      !this.#socket.destroyed &&
      !this.#closing &&
      this.#startup.activeClose === undefined
    );
  }

  get cleanupResources(): readonly string[] {
    return this.#cleanupResources();
  }

  #cleanupResources(extra: readonly string[] = []): string[] {
    return [
      ...(this.#process === undefined ? [] : ["ghidra-process"]),
      ...extra,
      ...this.#fileResources.cleanupResources,
      ...(this.#checkpoint?.cleanupResources ?? []),
      ...Object.values(bridgeRuntimePaths(this.#roots)),
    ];
  }

  #cleanupError(cause: unknown): AnalysisError {
    if (cause instanceof GhidraDiagnosticExportError) return cause;
    if (cause instanceof AnalysisError && cause.cleanupIncomplete)
      return this.#retainCleanupFailure(cause);
    const carried = isGhidraCleanupCarrier(cause)
      ? cause.cleanupFailure
      : undefined;
    const failure = new ProviderCleanupError(
      "ghidra",
      this.#cleanupResources(
        cause instanceof ArtifactReaderFailure
          ? cause.cleanup?.resources
          : undefined,
      ),
      {
        reason: errorMessage(cause),
        diagnostics: this.#diagnostics(),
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
    const { elapsed_ms: elapsedMs } = primary.diagnostics;
    primary = await this.#withMemoryCgroupEvidence(
      primary.withDiagnostics(
        elapsedMs === undefined
          ? refreshed.diagnostics
          : { ...refreshed.diagnostics, elapsed_ms: elapsedMs },
        refreshed.message,
      ),
    );
    const withExport = (failure: GhidraSessionError): GhidraSessionError =>
      failure.withDiagnostics({
        ...failure.diagnostics,
        ...this.#exportDiagnostics(),
      });
    try {
      await this.#cleanup();
      return err(withExport(primary));
    } catch (cause: unknown) {
      if (cause instanceof GhidraDiagnosticExportError)
        return err(withExport(primary));
      return err(
        withExport(primary).withCleanupFailure(this.#cleanupError(cause)),
      );
    }
  }

  #exportDiagnostics(): Record<string, JsonValue> {
    const { diagnostics_export_path: path, diagnostics_export_error: error } =
      this.#diagnostics();
    return {
      ...(path === undefined ? {} : { diagnostics_export_path: path }),
      ...(error === undefined ? {} : { diagnostics_export_error: error }),
    };
  }

  #requestClose(forceStop: boolean): Promise<void> {
    if (forceStop)
      return this.#startup.close(() => this.#cleanup(true), "force");
    const escalation = new AbortController();
    return this.#startup.close(() => this.#cleanup(false, escalation.signal), {
      escalate: () => {
        const failure = this.#failure(
          "process",
          "Ghidra close escalated to a forced stop",
        );
        escalation.abort(failure);
        this.#failAll(failure);
      },
      releaseStartup: () =>
        this.#socket === undefined || this.#socket.destroyed,
    });
  }

  get cancellationResets(): number {
    return this.#cancellationResets;
  }

  #stopAfterActiveCancellation(): Promise<Result<null, AnalysisError>> {
    this.#cancellationResets += 1;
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
    failure.bindCleanupResourceOwner(this);
    return this.#cleanupRelease.bind(failure);
  }

  get awaitingStart(): boolean {
    return (
      !this.#startupFailed &&
      !this.#startup.hasStartupAttempt &&
      this.#startup.activeClose === undefined &&
      !this.#hasOwnedResources() &&
      this.#repeatedElapsedStartup() === undefined
    );
  }

  operationHealthSnapshot(): ProviderOperationHealth | undefined {
    const exit = this.#process?.observedExit();
    const state =
      exit !== undefined
        ? "exited"
        : this.#socket?.destroyed === true
          ? "unreachable"
          : !this.#startup.startupSucceeded &&
              !this.#startup.startupPending &&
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

  diagnostics(): Readonly<Record<string, JsonValue>> {
    return structuredClone(this.#diagnostics());
  }

  requestActivity() {
    return this.#requestQueue.activity();
  }

  runtimeLineage() {
    return this.#lineage.snapshot();
  }

  async #start(signal: AbortSignal): Promise<GhidraStartResult> {
    if (signal.aborted) return err(this.#startupWaitCancellation(signal));
    if (this.#hasOwnedResources())
      return err(this.#failure("protocol", "Ghidra client is already started"));
    this.#startupFailed = false;
    this.#lastDiagnostics = {};
    this.#exportOutcome = undefined;
    this.#launchLogPaths = undefined;
    this.#launchOutputComplete = false;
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
    try {
      return await deadline.finishStartup(
        () => this.#startWithin(deadline),
        () => this.#startupInterrupted(deadline),
      );
    } catch (cause: unknown) {
      if (cause instanceof GhidraSessionError) return err(cause);
      throw cause;
    } finally {
      deadline.dispose();
    }
  }

  #hasOwnedResources(): boolean {
    return (
      this.#process !== undefined ||
      this.#launch !== undefined ||
      this.#socket !== undefined ||
      this.#roots.runtimeRoot !== undefined ||
      this.#roots.socketRoot !== undefined ||
      this.#fileResources.hasPending ||
      this.#checkpoint?.hasResources === true
    );
  }

  async #startWithin(
    deadline: ProviderStartupDeadline,
  ): Promise<GhidraStartResult> {
    if (
      this.#options.existingProject === true &&
      this.#options.debugCompanion !== undefined
    )
      return err(
        this.#failure(
          "admission",
          "Existing Ghidra project sessions cannot stage a dSYM debug companion",
          new GhidraAdmissionError("existing_project_debug_companion"),
        ),
      );
    const limits = this.#wire.admitSessionLimits();
    if (!limits.ok) return limits;
    let packedProgram: GhidraPackedProgram | undefined;
    try {
      packedProgram = await this.#checkpoint?.admit(
        this.#options.runId ?? randomUUID(),
        deadline.signal,
      );
      this.#checkpointRestore = packedProgram;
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
      this.#roots.runtimeRoot = await PrivateRuntimeRoot.create({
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
        this.#roots.runtimeRoot.path,
        this.#options.transport,
        this.#options.platform,
      );
      endpoint = allocated.endpoint;
      this.#roots.socketRoot = allocated.socketRoot;
      this.#endpointPath = endpoint.path;
    } catch (cause: unknown) {
      const failure = this.#failure(
        "start",
        "Ghidra private endpoint allocation failed",
        cause,
      );
      return this.#startupFailure(failure, deadline);
    }
    const intelHexTarget = this.#options.intelHexTarget;
    let snapshot: GhidraStagedTarget;
    try {
      if (intelHexTarget !== undefined) {
        const { intelHex, packedSha256 } = intelHexTarget;
        const staged = await prepareGhidraIntelHexSnapshot({
          kind: "stage",
          sourcePath: this.#options.targetPath,
          selection: intelHex.selection,
          maximumPackedBytes: intelHex.decodedBytes,
          expected: {
            program: intelHex,
            packedSha256,
            sourceSha256: this.#options.targetSha256,
          },
          signal: deadline.signal,
          resources: this.#fileResources,
          runtimeRoot: this.#roots.runtimeRoot,
        });
        if (!staged.ok) {
          if (
            staged.error.kind === "source-changed" ||
            staged.error.kind === "plan-changed"
          )
            throw new AnalysisArtifactChangedError(
              "open_binary",
              this.#options.targetPath,
              "The Intel HEX file or its address map changed. Reopen the original file.",
            );
          throw intelHexSnapshotFailure(staged.error);
        }
        if (staged.value.kind !== "staged")
          throw new Error("The Intel HEX file was not staged");
        snapshot = {
          path: staged.value.path,
          sha256: staged.value.commitment.packedSha256,
          sourceSha256: staged.value.commitment.sourceSha256,
          companionDsymSha256: null,
        };
      } else
        snapshot = await createGhidraTargetSnapshot(
          this.#options.targetPath,
          this.#roots.runtimeRoot.path,
          this.#options.targetSha256,
          {
            signal: deadline.signal,
            platform: this.#options.platform,
            resourceScope: this.#fileResources,
            ...(this.#options.universalSlice === undefined
              ? {}
              : {
                  slice: this.#options.universalSlice,
                  keepContainer:
                    this.#options.universalContainerImport === true,
                }),
            ...(this.#options.existingProject === true ||
            this.#options.debugCompanion !== undefined
              ? { skipCompanionDsym: true }
              : {}),
          },
        );
      this.#snapshotPath = snapshot.path;
      this.#importedSha256 = snapshot.sha256;
      this.#sourceSha256 = snapshot.sourceSha256;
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
      return this.#startupFailure(failure);
    }
    if (
      this.#options.existingProject !== true &&
      this.#options.debugCompanion === undefined &&
      snapshot.companionDsymSha256 !==
        (this.#options.companionDsymSha256 ?? null)
    )
      return this.#startupFailure(
        this.#failure(
          this.#checkpoint === undefined ? "start" : "checkpoint",
          "The sibling dSYM changed after analysis profile selection; reopen the target to resolve its analysis profile",
        ),
        deadline,
      );
    if (
      this.#checkpoint !== undefined &&
      ghidraCheckpointKey(
        this.#options.targetSha256,
        this.#checkpoint.selection.base_profile_digest,
      ) !== this.#checkpoint.selection.key
    )
      return this.#startupFailure(
        this.#failure(
          "checkpoint",
          "The checkpoint selection does not match the committed analysis profile; reopen the target to select its checkpoint",
        ),
        deadline,
      );
    if (this.#options.debugCompanion !== undefined) {
      let companionAdmission: JsonValue;
      if (packedProgram === undefined) {
        try {
          companionAdmission = await stageGhidraDebugCompanion(
            this.#options.debugCompanion,
            this.#roots.runtimeRoot.path,
            this.#snapshotPath,
            { signal: deadline.signal, resourceScope: this.#fileResources },
          );
        } catch (cause: unknown) {
          const failure =
            cause instanceof ArtifactReaderFailure &&
            cause.reason === "cancelled"
              ? this.#interruptionFailure(
                  deadline,
                  artifactFileCancellationCause(cause),
                )
              : this.#failure(
                  "start",
                  "Ghidra debug companion staging failed",
                  cause,
                );
          return this.#startupFailure(failure);
        }
      } else {
        companionAdmission = {
          dsym: {
            source_path: this.#options.debugCompanion.sourcePath,
            member_sha256: this.#options.debugCompanion.memberSha256,
            uuid: this.#options.debugCompanion.uuid,
            staged_member: null,
          },
        };
      }
      this.#targetAdmission =
        this.#targetAdmission === undefined
          ? companionAdmission
          : {
              ...(this.#targetAdmission as Record<string, JsonValue>),
              ...(companionAdmission as Record<string, JsonValue>),
            };
    }
    if (deadline.signal.aborted) return this.#startupInterrupted(deadline);
    this.#token = randomBytes(32).toString("hex");
    this.#authenticationTokens.add(this.#token);
    this.#lineage.reset();
    this.#runId = this.#options.runId ?? randomUUID();
    if (this.#options.diagnosticsDir !== undefined) {
      try {
        this.#diagnosticExport = await GhidraDiagnosticExport.create(
          this.#options.diagnosticsDir,
          this.#token,
          {
            run_id: this.#runId,
            target_sha256: this.#options.targetSha256,
            profile_digest: this.#options.profileDigest,
          },
          this.#fileResources,
        );
      } catch (cause: unknown) {
        return this.#startupFailure(
          this.#failure(
            "start",
            "Ghidra diagnostic export allocation failed",
            cause,
          ),
        );
      }
    }
    if (deadline.signal.aborted) return this.#startupInterrupted(deadline);
    this.#memoryCgroupBaseline = await this.#readMemoryCgroup();
    if (deadline.signal.aborted) return this.#startupInterrupted(deadline);
    const launched = await this.#options.launcher
      .launch(
        {
          runtimeRoot: this.#roots.runtimeRoot.path,
          transport: endpoint.transport,
          endpointPath: endpoint.path,
          token: this.#token,
          runId: this.#runId,
          targetPath: this.#snapshotPath,
          targetSha256: this.#importedSha256 ?? this.#options.targetSha256,
          ...(this.#options.universalSlice === undefined
            ? {}
            : { targetFileOffsetBase: this.#options.universalSlice.offset }),
          ...(this.#sourceSha256 === undefined
            ? {}
            : { targetSourceSha256: this.#sourceSha256 }),
          providerVersion: this.#options.providerVersion,
          profileDigest: this.#options.profileDigest,
          ...(packedProgram === undefined ? {} : { packedProgram }),
        },
        {
          signal: deadline.signal,
          resourceScope: this.#fileResources,
          attachSupervisor: (launch) => this.#createProcessSupervisor(launch),
        },
      )
      .catch((cause: unknown) =>
        err(this.#failure("start", "Ghidra launcher failed", cause)),
      );
    if (!launched.ok) {
      if (launched.error instanceof GhidraLaunchError) {
        this.#launchLogPaths = launched.error.logPaths;
        this.#launchOutputComplete = launched.error.outputComplete === true;
      }
      const partialLaunch =
        launched.error instanceof GhidraLaunchError
          ? launched.error.partialLaunch
          : undefined;
      if (partialLaunch !== undefined) {
        this.#launch = partialLaunch;
        this.#process =
          partialLaunch.supervisor ??
          this.#createProcessSupervisor(partialLaunch);
      } else {
        this.#processSnapshot = undefined;
        this.#startupOutputCheckpoint = undefined;
      }
      const producerFailure =
        launched.error instanceof AnalysisCancelledError
          ? launched.error
          : launched.error instanceof GhidraLaunchError
            ? launched.error.primaryFailure
            : undefined;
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
      const reported =
        readError === undefined
          ? failure
          : readError.cleanupIncomplete
            ? failure.withCleanupFailure(readError)
            : failure.retainSecondaryFailure(readError);
      return this.#startupFailure(reported, deadline);
    }
    this.#launch = launched.value;
    this.#process =
      launched.value.supervisor ??
      this.#createProcessSupervisor(launched.value);
    const completed = await this.#connectAndHandshake(endpoint, deadline);
    if (!completed.ok) return this.#startupFailure(completed.error, deadline);
    await launched.value.onReady?.(deadline.signal);
    if (intelHexTarget !== undefined) {
      const limits = this.#wire.sessionLimits();
      const observed = await this.#wire.request(
        "inspect_native_load_image",
        {},
        {
          signal: deadline.signal,
          timeoutMs: deadline.remainingMs(),
          ...(limits === undefined ? {} : { limits }),
        },
      );
      if (!observed.ok)
        return this.#startupFailure(
          observed.error.kind === "cancelled" ||
            observed.error.kind === "timeout"
            ? this.#interruptionFailure(deadline, observed.error)
            : observed.error,
          deadline,
        );
      const measured = parseGhidraInventoryResult(
        "inspect_native_load_image",
        observed.value,
        null,
      );
      if (!measured.ok)
        return this.#startupFailure(
          this.#failure(
            "protocol",
            "Ghidra returned an invalid Intel HEX memory map",
            measured.error,
          ),
          deadline,
        );
      const verified = attestGhidraIntelHexLoadImage(
        intelHexTarget,
        measured.value.value,
      );
      if (!verified.ok || verified.value.status !== "verified")
        return this.#startupFailure(
          this.#failure(
            "admission",
            "Ghidra's memory map does not match the selected Intel HEX program",
            new GhidraAdmissionError(
              "decoded_map_mismatch",
              decodedMapMismatch(verified),
            ),
          ),
          deadline,
        );
    }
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
    if (this.#checkpoint !== undefined && packedProgram === undefined) {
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

  async #saveCheckpoint(
    force: boolean,
    signal?: AbortSignal,
    leaseSignal: AbortSignal | undefined = signal,
  ): Promise<void> {
    const owner = this.#checkpoint;
    const runtime = this.#roots.runtimeRoot;
    if (owner === undefined || runtime === undefined) return;
    await this.#finishCheckpointStaging(signal, leaseSignal);
    const path = join(runtime.path, `checkpoint-${randomUUID()}.gzf`);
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
    for (let attempt = 0; ; attempt += 1) {
      const connected = await this.#connect(endpoint, deadline);
      if (!connected.ok) return connected;
      const completed = await completeGhidraStartupHandshake({
        deadline,
        request: (method, params, requestOptions) =>
          this.#wire.request(method, params, requestOptions),
        parseSessionInfo: (value) => this.#parseSessionInfo(value),
        failure: this.#failure,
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
      this.#releaseSocket();
      this.#replies.reset();
    }
  }

  get #socket(): Socket | undefined {
    return this.#transport?.socket;
  }

  #releaseSocket(): void {
    this.#transport?.detach();
    this.#transport?.socket.destroy();
    this.#transport = undefined;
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
      handlers: {
        reader: this.#replies,
        error: this.#onSocketError,
        close: this.#onSocketClose,
      },
    });
    if (!connected.ok) return connected;
    this.#transport = connected.value;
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
      targetSha256: this.#importedSha256 ?? this.#options.targetSha256,
      ...(this.#options.expectedLanguageId === undefined
        ? {}
        : { expectedLanguageId: this.#options.expectedLanguageId }),
      ...(this.#options.expectedCompilerSpecId === undefined
        ? {}
        : { expectedCompilerSpecId: this.#options.expectedCompilerSpecId }),
      ...(this.#options.expectedImageBase === undefined
        ? {}
        : { expectedImageBase: this.#options.expectedImageBase }),
      ...(this.#options.expectedAnalysisThreads === undefined ||
      this.#checkpointRestore !== undefined
        ? {}
        : { expectedAnalysisThreads: this.#options.expectedAnalysisThreads }),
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
        this.#startup.startupSucceeded &&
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
      let exitGraceMs = 500;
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
        if (shutdown.ok && isGhidraShutdownAcknowledgement(shutdown.value))
          exitGraceMs = SHUTDOWN_TIMEOUT_MS;
        else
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
      this.#releaseSocket();
      if (this.#process !== undefined) {
        await this.#process.waitForExit(exitGraceMs, escalation);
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
          throw this.#failure(
            "process",
            `Ghidra process cleanup was incomplete: ${stopped.reason}`,
          );
        }
      }
      if (this.#diagnosticExport !== undefined) {
        const exported = this.#diagnosticExport;
        let failure: unknown;
        try {
          await exported.finish(
            this.#launch ?? this.#launchLogPaths,
            this.#process !== undefined
              ? this.#process.observedOutputClose() &&
                  this.#processSnapshot?.outputIncomplete !== true
              : this.#launchOutputComplete,
          );
        } catch (cause: unknown) {
          failure = cause;
        }
        this.#exportOutcome = {
          path: exported.path,
          ...(failure === undefined ? {} : { failure }),
        };
        this.#diagnosticExport = undefined;
      }
      if (this.#checkpointSaveRefused) {
        this.#releasedUnsaved = this.#discardReport() ?? undefined;
        this.#checkpointSaveRefused = false;
      }
      this.#lastDiagnostics = this.#diagnostics();
      this.#process = undefined;
      this.#launch = undefined;
      this.#launchLogPaths = undefined;
      this.#launchOutputComplete = false;
      this.#startupOutputCheckpoint = undefined;
      await this.#checkpoint?.retryCleanup();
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
      const release = this.#cleanupRelease;
      release.confirm();
      this.#cleanupRelease = new AnalysisCleanupRelease();
      const exportFailure = this.#exportOutcome?.failure;
      this.#exportOutcome = undefined;
      if (exportFailure !== undefined)
        throw release.bind(
          new GhidraDiagnosticExportError("ghidra", "diagnostic_export", {
            diagnostics: {
              ...this.#lastDiagnostics,
              reason: String(exportFailure),
            },
            cause: exportFailure,
          }),
        );
    } finally {
      this.#closing = false;
    }
  }

  async #removeRuntimeRoots(): Promise<void> {
    const { failures, firstCause } = await closeBridgeRuntimeRoots(this.#roots);
    if (failures.length === 0) return;
    const paths = failures.map(({ path }) => path);
    throw this.#retainCleanupFailure(
      new ProviderCleanupError(
        "ghidra",
        paths,
        {
          reason:
            "Ghidra's private runtime directory could not be removed; it is retained for a later close.",
          leftover_paths: paths,
          failures: failures.map(
            ({ path, cause }) => `${path}: ${errorMessage(cause)}`,
          ),
          ...this.#exportDiagnostics(),
        },
        { cause: firstCause },
      ),
    );
  }

  #redactAuthentication(value: string, incomplete = false): string {
    return redactExplicitText(value, [...this.#authenticationTokens], {
      cutOff: incomplete,
    });
  }

  #createProcessSupervisor(launch: GhidraLaunch): ProviderProcessSupervisor {
    const supervisor = new ProviderProcessSupervisor(launch, {
      maxDiagnosticBytes: GHIDRA_PROCESS_DIAGNOSTIC_BYTES,
      runtime: "jvm",
      onOutput: (stream, bytes) => this.#diagnosticExport?.write(stream, bytes),
      onDiagnostic: (event) => this.#onProcessDiagnostic(event),
    });
    this.#startupOutputCheckpoint = supervisor.checkpointOutput();
    return supervisor;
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
    const { message, cause } = bridgeReplyFailure(
      "Ghidra",
      failure,
      this.#wire.replyLimit().source,
    );
    this.#readAheadCancellation.stop();
    const error = this.#failure("protocol", message, cause);
    this.#requestQueue.failQueued(error);
    this.#failAll(error);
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
    if (deadline.interruption === "cancelled")
      return this.#failure("cancelled", "Ghidra startup was cancelled", cause, {
        cancellation: { reason: deadline.signal.reason },
      });
    return ghidraStartupTimeout(deadline, this.#failure, cause);
  }

  #diagnostics(
    requestedScope: GhidraDiagnosticsScope = "session",
  ): Readonly<Record<string, JsonValue>> {
    const scope =
      requestedScope === "request" &&
      this.#startup.startupSucceeded &&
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
    const exportPath =
      this.#diagnosticExport?.path ?? this.#exportOutcome?.path;
    const exportFailure = this.#exportOutcome?.failure;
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
        ...bridgeRuntimePaths(this.#roots),
        ...(exportPath === undefined
          ? {}
          : { diagnosticsExportPath: exportPath }),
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
      ...(exportFailure === undefined
        ? {}
        : {
            diagnostics_export_error: this.#redactAuthentication(
              String(exportFailure),
            ),
          }),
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
