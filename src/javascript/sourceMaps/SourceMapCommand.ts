import {
  AbortedWait,
  waitForAbortable,
} from "../../process/AbortablePromise.js";
import {
  WEB_SOURCE_MAP_LIMITS,
  sourceMapBudgetLimit,
  sourceMapLimitSelection,
  sourceMapLimitRecovery,
  type SourceMapLimits,
} from "../../domain/sourceMapLimits.js";
import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisCleanupRelease } from "../../domain/analysisCleanupRelease.js";
import {
  analysisErrorWithCleanupFailure,
  withProjectedCleanupResources,
} from "../../domain/analysisErrorCleanup.js";
import { analysisErrorWithCancellation } from "../../domain/analysisErrorCancellation.js";
import {
  AnalysisOutputError,
  AnalysisResourceConstraintError,
  AnalysisTimeoutError,
  OwnerCancellation,
  cancelledBy,
  carriedReason,
} from "../../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  DEFAULT_WEB_SOURCE_MAP_DECODE_TIMEOUT_MS,
  webSourceMapDecodeTimeoutRecovery,
  type WebSourceMapReport,
} from "../../domain/webSourceLocation.js";
import { parseSourceMapReply } from "./SourceMapReply.js";
import { PrivateRuntimeRoot } from "../../process/PrivateRuntimeRoot.js";
import { DarwinProcessOwnershipInspectionError } from "../../process/DarwinProcessRunTokenReader.js";
import { isProcessOwnershipInspectionCancellation } from "../../process/ProcessInspectionCancellation.js";
import {
  RuntimeControlUnavailableError,
  runtimeControlCapabilityError,
} from "../../domain/runtimeControlUnavailableError.js";
import { ProviderStartupDeadline } from "../../process/ProviderDeadline.js";
import { javaScriptWorkerMemoryLimitBytes } from "../../process/JavaScriptWorkerMemoryLimit.js";
import { cleanupOwnedProcessGroup } from "../../process/ProcessOwnership.js";
import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
  type OwnedProviderProcessSpawnOptions,
  type ProviderProcessDiagnostic,
  type ProviderProcessExitObservation,
  type ProviderProcessSnapshot,
  type SpawnedOwnedProviderProcess,
} from "../../process/ProviderProcess.js";
import { prepareProcessOwnershipInspection } from "../../process/ProcessOwnershipObservation.js";
import { capturedProviderOutput } from "../../process/capturedProviderOutput.js";
import {
  classifyProviderFailure,
  type ProviderFailureDialect,
} from "../../providers/classifyProviderFailure.js";
import { errorMessage } from "../../kernel/errorMessage.js";

const OPERATION = "trace_web_source_location";
const PROVIDER = "source-map-decoder";
/** Launcher seam retains the actual codec protocol and ownership supervisor. */
export type SourceMapCodecLauncher = (
  options: OwnedProviderProcessSpawnOptions,
) => Promise<SpawnedOwnedProviderProcess>;
/** Runtime implementations establish privacy before returning an owned directory. */
export interface SourceMapCodecRuntime {
  readonly path: string;
  close(): Promise<void>;
}
/** Replaceable acquisition boundaries for an owned codec operation. */
export interface SourceMapDecoderDependencies {
  readonly launcher?: SourceMapCodecLauncher;
  readonly createRuntime?: () => Promise<SourceMapCodecRuntime>;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  /** Prepare host inspection outside the codec deadline, using its typed cancellation outcome. */
  readonly prepareOwnership?: (signal?: AbortSignal) => Promise<void>;
}

export interface SourceMapCodecSession {
  codec?: OwnedCodec | undefined;
}

export interface SourceMapCleanupOwner {
  close(): Promise<ProviderCleanupError | undefined>;
}

/** The caller retains retry authority independently of the returned error. */
export interface SourceMapCleanupRetention {
  owner?: SourceMapCleanupOwner | undefined;
}

type CodecPhysicalObservation =
  | {
      readonly kind: "exit";
      readonly exit: ProviderProcessExitObservation;
    }
  | {
      readonly kind: "process-error";
      readonly message: string;
      readonly cause: Error;
    }
  | { readonly kind: "output-limit"; readonly stream: "stdout" | "stderr" };
type CodecOutcome =
  | {
      readonly kind: "physical";
      readonly observation: CodecPhysicalObservation;
    }
  | { readonly kind: "cancelled"; readonly callerReason: unknown }
  | { readonly kind: "timeout" };

export class SourceMapCleanupFailure extends ProviderCleanupError {
  constructor(
    resources: readonly string[],
    diagnostics: Readonly<Record<string, JsonValue>>,
  ) {
    super(PROVIDER, resources, diagnostics, { operation: OPERATION });
  }
}

/** Interpret a trusted codec reply, then release its process and private root. */
export const runSourceMapCommand = async (
  request: string,
  path: string,
  options: ExecutionOptions | undefined,
  dependencies: SourceMapDecoderDependencies,
  retainedCleanup: SourceMapCleanupRetention,
  decodeTimeoutMs: number = DEFAULT_WEB_SOURCE_MAP_DECODE_TIMEOUT_MS,
  limits: SourceMapLimits = WEB_SOURCE_MAP_LIMITS,
  session?: SourceMapCodecSession,
): Promise<Result<WebSourceMapReport, AnalysisError>> => {
  try {
    await (dependencies.prepareOwnership ?? prepareProcessOwnershipInspection)(
      options?.signal,
    );
  } catch (cause: unknown) {
    const signal = options?.signal;
    const preparation =
      cause instanceof DarwinProcessOwnershipInspectionError
        ? cause
        : undefined;
    const cancellation = isProcessOwnershipInspectionCancellation(cause)
      ? cause
      : preparation?.cancellation;
    const failure =
      cancellation !== undefined
        ? cancelledBy(OPERATION, carriedReason(cancellation.reason))
        : cause instanceof AnalysisError
          ? cause
          : new ProviderAdapterError(PROVIDER, OPERATION, {
              cause,
              ...(preparation?.capturedOutput === undefined
                ? {}
                : { capturedOutput: preparation.capturedOutput }),
              diagnostics: {
                map_path: path,
                error_message: errorMessage(cause),
                phase: "process_ownership_preparation",
              },
            });
    const primary = signal?.aborted
      ? analysisErrorWithCancellation(failure, cancelledBy(OPERATION, signal))
      : failure;
    if (preparation?.cleanupFailure === undefined) return err(primary);
    const owner = new PreparationCleanup(preparation, path);
    retainedCleanup.owner = owner;
    return err(
      withProjectedCleanupResources(
        analysisErrorWithCleanupFailure(
          primary,
          preparation.cleanupFailure,
          OPERATION,
        ),
        preparation.cleanupFailure,
        owner,
      ),
    );
  }
  const previous = session?.codec;
  if (session !== undefined) session.codec = undefined;
  if (previous !== undefined && !previous.canReuse(limits)) {
    const cleanup = await previous.close();
    if (cleanup !== undefined) {
      retainedCleanup.owner = previous;
      return err(
        options?.signal?.aborted
          ? analysisErrorWithCancellation(
              cleanup,
              cancelledBy(OPERATION, options.signal),
            )
          : cleanup,
      );
    }
  }
  const deadline = new ProviderStartupDeadline(
    decodeTimeoutMs,
    options?.signal,
  );
  const command = new OwnedCodec(
    path,
    dependencies,
    deadline,
    decodeTimeoutMs,
    limits,
    session !== undefined,
  );
  if (previous?.canReuse(limits)) command.adopt(previous);
  let result: Result<WebSourceMapReport, AnalysisError>;
  try {
    const started = await command.start(request);
    result = started.ok
      ? parseSourceMapReply(
          await command.collect(),
          path,
          javaScriptWorkerMemoryLimitBytes(limits.codecHeapMiB),
          limits.codecHeapMiB,
        )
      : started;
  } catch (cause: unknown) {
    result = err(command.failure(cause));
  } finally {
    command.dispose();
    deadline.dispose();
  }
  if (session !== undefined && result.ok && !options?.signal?.aborted) {
    session.codec = command;
    return result;
  }
  const cleanup = await command.close();
  const observation = result.ok ? result.value : undefined;
  const completed = options?.signal?.aborted
    ? err(
        analysisErrorWithCancellation(
          result.ok ? undefined : result.error,
          cancelledBy(OPERATION, options.signal, {
            partialObservation: observation,
          }),
        ),
      )
    : result;
  if (cleanup === undefined) return completed;
  if (observation !== undefined) cleanup.retainPartialObservation(observation);
  retainedCleanup.owner = command;
  return completed.ok
    ? err(cleanup)
    : err(
        withProjectedCleanupResources(
          analysisErrorWithCleanupFailure(completed.error, cleanup, OPERATION),
          cleanup,
          command,
        ),
      );
};

/** Keep the exact Darwin helper owner available after failed preparation cleanup. */
class PreparationCleanup implements SourceMapCleanupOwner {
  constructor(
    readonly preparation: DarwinProcessOwnershipInspectionError,
    readonly path: string,
  ) {}

  get cleanupResources(): readonly string[] {
    return this.preparation.cleanupFailure?.cleanupResources ?? [];
  }

  async close(): Promise<ProviderCleanupError | undefined> {
    const cleanup = this.preparation.cleanupFailure;
    if (cleanup === undefined || !cleanup.cleanupIncomplete) return undefined;
    try {
      if (this.preparation.cleanupOwner !== undefined)
        await this.preparation.cleanupOwner.close();
    } catch (cause: unknown) {
      return withProjectedCleanupResources(
        new SourceMapCleanupFailure(cleanup.cleanupResources, {
          map_path: this.path,
          cleanup_failures: [errorMessage(cause)],
        }),
        cleanup,
        this,
      );
    }
    return cleanup.cleanupIncomplete
      ? withProjectedCleanupResources(
          new SourceMapCleanupFailure(cleanup.cleanupResources, {
            map_path: this.path,
            cleanup_failures: [
              "Ownership preparation cleanup remains incomplete",
            ],
          }),
          cleanup,
          this,
        )
      : undefined;
  }
}

class OwnedCodec implements SourceMapCleanupOwner {
  #runId = `rea-source-map-${randomUUID()}`;
  #runtime: SourceMapCodecRuntime | undefined;
  #supervisor: ProviderProcessSupervisor | undefined;
  #dispatch: { owner: OwnedCodec } | undefined;
  #resolveReply!: () => void;
  readonly #reply = new Promise<void>((resolve) => {
    this.#resolveReply = resolve;
  });
  #requestPath: string | undefined;
  /** Reported by every close failure until a later close releases the codec. */
  #cleanupRelease: AnalysisCleanupRelease | undefined;
  #outcome: CodecOutcome | undefined;
  #drainStop: CodecPhysicalObservation | undefined;
  readonly #wakeController = new AbortController();
  readonly #onInterruption: () => void;
  constructor(
    readonly path: string,
    readonly dependencies: SourceMapDecoderDependencies,
    readonly deadline: ProviderStartupDeadline,
    readonly decodeTimeoutMs: number,
    readonly limits: SourceMapLimits,
    readonly persistent: boolean,
  ) {
    this.#onInterruption = () => this.#observeInterruption();
    if (deadline.signal.aborted) this.#observeInterruption();
    else
      deadline.signal.addEventListener("abort", this.#onInterruption, {
        once: true,
      });
  }

  /** Stop recording event order after an outcome has been selected. */
  dispose(): void {
    this.deadline.signal.removeEventListener("abort", this.#onInterruption);
  }

  canReuse(limits: SourceMapLimits): boolean {
    return (
      this.#supervisor !== undefined &&
      this.#outcome === undefined &&
      this.limits.codecHeapMiB === limits.codecHeapMiB &&
      this.limits.outputBytes === limits.outputBytes
    );
  }

  adopt(previous: OwnedCodec): void {
    this.#runId = previous.#runId;
    this.#runtime = previous.#runtime;
    this.#supervisor = previous.#supervisor;
    this.#dispatch = previous.#dispatch;
    if (this.#dispatch !== undefined) this.#dispatch.owner = this;
    this.#supervisor?.resetOutput();
    previous.#runtime = undefined;
    previous.#supervisor = undefined;
    previous.#dispatch = undefined;
  }

  async start(request: string): Promise<Result<void, AnalysisError>> {
    this.check();
    this.#runtime ??= await (
      this.dependencies.createRuntime ??
      (() => PrivateRuntimeRoot.create({ prefix: "rea-source-map-" }))
    )();
    this.check();
    const requestPath = join(this.#runtime.path, "request.json");
    this.#requestPath = requestPath;
    await writeFile(requestPath, request, {
      flag: "wx",
      mode: 0o600,
      signal: this.deadline.signal,
    });
    this.check();
    if (this.#supervisor === undefined) {
      const launched = await this.#launch(this.#runtime.path, requestPath);
      if (!launched.ok) return launched;
    }
    if (this.persistent) {
      this.check();
      const stdin = this.#supervisor?.launch.process.stdin;
      if (!stdin) throw new Error("Codec request stream is unavailable");
      stdin.write(
        JSON.stringify({
          path: requestPath,
          limits: sourceMapLimitSelection(this.limits),
        }) + "\n",
      );
    }
    return ok(undefined);
  }

  async #launch(
    cwd: string,
    requestPath: string,
  ): Promise<Result<void, AnalysisError>> {
    const environment: NodeJS.ProcessEnv = {
      ...(this.dependencies.environment ?? process.env),
      UV_THREADPOOL_SIZE: "1",
    };
    delete environment.NODE_OPTIONS;
    const launchOptions: OwnedProviderProcessSpawnOptions = {
      command: process.execPath,
      arguments: [
        `--max-old-space-size=${String(this.limits.codecHeapMiB)}`,
        "--max-semi-space-size=8",
        "--v8-pool-size=1",
        "--single-threaded",
        "--stack_size=2048",
        fileURLToPath(new URL("./SourceMapCodecProcess.js", import.meta.url)),
        ...(this.persistent
          ? ["--session"]
          : [
              requestPath,
              JSON.stringify(sourceMapLimitSelection(this.limits)),
            ]),
      ],
      runId: this.#runId,
      cwd,
      hostEnvironment: environment,
      ...(javaScriptWorkerMemoryLimitBytes(this.limits.codecHeapMiB) === null
        ? {}
        : {
            memoryLimitBytes: javaScriptWorkerMemoryLimitBytes(
              this.limits.codecHeapMiB,
            )!,
          }),
      signal: this.deadline.signal,
      ...(this.persistent ? { stdin: "pipe" as const } : {}),
    };
    let spawned: SpawnedOwnedProviderProcess;
    try {
      spawned = await (this.dependencies.launcher ?? spawnOwnedProviderProcess)(
        launchOptions,
      );
    } catch (cause: unknown) {
      this.#observeInterruption();
      if (this.#outcome?.kind === "timeout") return err(this.failure(cause));
      // Only the process owner can say the rejection was caused by cancellation.
      return err(
        isProcessOwnershipInspectionCancellation(cause)
          ? cancelledBy(OPERATION, carriedReason(cause.reason))
          : classifyProviderFailure(cause, this.#failureDialect()),
      );
    }
    const dispatch: { owner: OwnedCodec } = { owner: this };
    this.#dispatch = dispatch;
    this.#supervisor = new ProviderProcessSupervisor(
      {
        ...spawned,
        ownsProcessLifetime: true,
        cleanup:
          spawned.cleanup ??
          (() => cleanupOwnedProcessGroup(spawned.ownership)),
      },
      {
        maxDiagnosticBytes:
          this.limits.outputBytes + 1024 * 1024 + Number(this.persistent),
        onDiagnostic: (event) => dispatch.owner.#onDiagnostic(event),
      },
    );
    if (this.persistent) {
      spawned.process.stdout?.on("data", (chunk: Buffer | string) => {
        if (
          typeof chunk === "string" ? chunk.endsWith("\n") : chunk.at(-1) === 10
        ) {
          dispatch.owner.#resolveReply();
        }
      });
      spawned.process.stdin?.on("error", (cause: Error) => {
        dispatch.owner.#recordPhysicalFailure({
          kind: "process-error",
          message: cause.message,
          cause,
        });
      });
    }
    return ok(undefined);
  }

  #onDiagnostic(event: ProviderProcessDiagnostic): void {
    if (
      event.type === "exit" &&
      (this.persistent || event.code !== 0 || event.signal !== null)
    )
      this.#recordPhysicalFailure({
        kind: "exit",
        exit: { code: event.code, signal: event.signal },
      });
    if (event.type === "error")
      this.#recordPhysicalFailure({
        kind: "process-error",
        message: event.message,
        cause: event.cause ?? new Error(event.message),
      });
    if (
      event.type === "output" &&
      (event.truncated === true ||
        event.totalBytes >
          (event.stream === "stdout"
            ? this.limits.outputBytes + Number(this.persistent)
            : 1024 * 1024))
    )
      this.#recordPhysicalFailure({
        kind: "output-limit",
        stream: event.stream,
      });
  }

  async collect(): Promise<string> {
    const supervisor = this.#supervisor;
    if (supervisor === undefined)
      throw new Error("Codec process was not acquired");
    const wakeSignal = AbortSignal.any([
      this.deadline.signal,
      this.#wakeController.signal,
    ]);
    if (this.persistent) {
      const completed = await waitForAbortable(this.#reply, wakeSignal);
      if (completed instanceof AbortedWait) this.check();
      this.check();
      const snapshot = supervisor.snapshot();
      if (snapshot.memoryLimitReached === true)
        throw this.#memoryLimitFailure(snapshot);
      await unlink(this.#requestPath!);
      this.check();
      supervisor.resetOutput();
      return snapshot.stdout.text.slice(0, -1);
    }
    while (!(await supervisor.waitForOutputClose(undefined, wakeSignal))) {
      const outcome = this.#outcome;
      if (
        outcome?.kind !== "physical" ||
        outcome.observation.kind !== "exit" ||
        this.deadline.signal.aborted ||
        this.#drainStop !== undefined
      )
        this.check();
    }
    this.check();
    const snapshot = supervisor.snapshot();
    // No partial codec result exists; a reached limit fails the whole trace.
    if (snapshot.memoryLimitReached === true)
      throw this.#memoryLimitFailure(snapshot);
    return snapshot.stdout.text;
  }

  check(): void {
    this.#observeInterruption();
    const outcome = this.#outcome;
    if (outcome?.kind === "physical")
      throw this.#physicalFailure(outcome.observation);
    if (outcome?.kind === "cancelled")
      throw cancelledBy(OPERATION, carriedReason(outcome.callerReason));
    if (outcome?.kind === "timeout")
      throw new AnalysisTimeoutError(
        OPERATION,
        this.decodeTimeoutMs,
        webSourceMapDecodeTimeoutRecovery(this.decodeTimeoutMs),
      );
  }

  failure(cause: unknown): AnalysisError {
    this.#observeInterruption();
    const outcome = this.#outcome;
    if (outcome?.kind === "physical")
      return this.#physicalFailure(outcome.observation);
    if (outcome?.kind === "cancelled")
      return cancelledBy(OPERATION, carriedReason(outcome.callerReason));
    if (outcome?.kind === "timeout")
      return new AnalysisTimeoutError(
        OPERATION,
        this.decodeTimeoutMs,
        webSourceMapDecodeTimeoutRecovery(this.decodeTimeoutMs),
      );
    return classifyProviderFailure(cause, this.#failureDialect());
  }

  #failureDialect(): ProviderFailureDialect {
    return {
      providerId: PROVIDER,
      operation: OPERATION,
      recognise: (cause) =>
        cause instanceof RuntimeControlUnavailableError
          ? runtimeControlCapabilityError(PROVIDER, OPERATION, cause)
          : undefined,
      unclassified: (cause, details) =>
        new ProviderAdapterError(PROVIDER, OPERATION, {
          ...details,
          cause,
          diagnostics: {
            map_path: this.path,
            error_message: errorMessage(cause),
          },
        }),
    };
  }

  #observeInterruption(): void {
    if (this.#outcome !== undefined) return;
    if (!this.deadline.signal.aborted) return;
    const interruption = this.deadline.interruption;
    if (interruption === undefined) return;
    this.#outcome =
      interruption === "cancelled"
        ? { kind: "cancelled", callerReason: this.deadline.signal.reason }
        : { kind: "timeout" };
  }

  #recordPhysicalFailure(observation: CodecPhysicalObservation): void {
    this.#observeInterruption();
    if (this.#outcome === undefined)
      this.#outcome = { kind: "physical", observation };
    else if (observation.kind !== "exit" && this.#drainStop === undefined)
      this.#drainStop = observation;
    if (
      (this.persistent || observation.kind !== "exit") &&
      !this.#wakeController.signal.aborted
    )
      this.#wakeController.abort(OwnerCancellation.noLongerNeeded);
  }

  #physicalFailure(observation: CodecPhysicalObservation): AnalysisError {
    const snapshot = this.#supervisor?.snapshot();
    if (observation.kind === "exit") {
      if (snapshot?.memoryLimitReached === true)
        return this.#memoryLimitFailure(snapshot);
      return this.#exitFailure(observation.exit, snapshot);
    }
    if (observation.kind === "process-error")
      return this.#processErrorFailure(observation, snapshot);
    return this.#outputLimitFailure(snapshot, observation.stream);
  }

  #exitFailure(
    exit: ProviderProcessExitObservation,
    snapshot: ProviderProcessSnapshot | undefined,
  ): AnalysisError {
    const outputComplete = this.#supervisor?.observedOutputClose() ?? false;
    const capturedOutput = this.#capturedOutput(snapshot, exit, outputComplete);
    return new ProviderAdapterError(PROVIDER, OPERATION, {
      diagnostics: {
        map_path: this.path,
        exit_code: exit.code,
        signal: exit.signal,
        output_complete: outputComplete,
        stderr: snapshot?.stderr.text ?? "",
        ...(this.#drainStop?.kind === "output-limit"
          ? { output_limit_reached: true }
          : {}),
        ...(this.#drainStop?.kind === "process-error"
          ? { drain_error_message: this.#drainStop.message }
          : {}),
      },
      ...(capturedOutput === undefined ? {} : { capturedOutput }),
    });
  }

  #processErrorFailure(
    observation: Extract<CodecPhysicalObservation, { kind: "process-error" }>,
    snapshot: ProviderProcessSnapshot | undefined,
  ): AnalysisError {
    const outputComplete = this.#supervisor?.observedOutputClose() ?? false;
    const capturedOutput = this.#capturedOutput(
      snapshot,
      undefined,
      outputComplete,
    );
    return new ProviderAdapterError(PROVIDER, OPERATION, {
      cause: observation.cause,
      diagnostics: {
        map_path: this.path,
        error_message: observation.message,
        output_complete: outputComplete,
      },
      ...(capturedOutput === undefined ? {} : { capturedOutput }),
    });
  }

  #outputLimitFailure(
    snapshot: ProviderProcessSnapshot | undefined,
    stream: "stdout" | "stderr",
  ): AnalysisError {
    const outputComplete = this.#supervisor?.observedOutputClose() ?? false;
    const capturedOutput = this.#capturedOutput(
      snapshot,
      undefined,
      outputComplete,
    );
    return new AnalysisOutputError(
      OPERATION,
      stream === "stdout"
        ? "Codec output exceeds its complete-evidence budget."
        : "Codec diagnostic output exceeds its 1048576-byte allowance.",
      {
        ...(stream === "stdout"
          ? {
              limit: sourceMapBudgetLimit(
                "output_bytes",
                this.limits.outputBytes,
              ),
            }
          : {}),
        remediationAction:
          stream === "stdout"
            ? sourceMapLimitRecovery("output_bytes", this.limits.outputBytes)
            : "The codec stderr diagnostic allowance is fixed at 1048576 bytes; no source_map_limits field raises it. Inspect retained diagnostics before another call.",
        capturedOutput: {
          stdout: capturedOutput?.stdout ?? "",
          stderr: capturedOutput?.stderr ?? "",
          stdout_bytes: capturedOutput?.stdout_bytes ?? 0,
          stderr_bytes: capturedOutput?.stderr_bytes ?? 0,
          truncated: true,
        },
      },
    );
  }

  #capturedOutput(
    snapshot: ProviderProcessSnapshot | undefined,
    exit: ProviderProcessExitObservation | undefined,
    outputComplete: boolean,
  ) {
    if (snapshot === undefined) return undefined;
    const captured = capturedProviderOutput(
      exit === undefined
        ? snapshot
        : { ...snapshot, exitCode: exit.code, signal: exit.signal },
    );
    return {
      ...captured,
      truncated: captured.truncated || !outputComplete,
    };
  }

  #memoryLimitFailure(snapshot: ProviderProcessSnapshot): AnalysisError {
    return new AnalysisResourceConstraintError(
      OPERATION,
      "memory",
      `Source-map codec reached its ${javaScriptWorkerMemoryLimitBytes(this.limits.codecHeapMiB) === null ? "" : `${String(javaScriptWorkerMemoryLimitBytes(this.limits.codecHeapMiB))}-byte `}process memory limit for ${this.path}; no partial evidence was returned. ${sourceMapLimitRecovery("codec_heap_mib", this.limits.codecHeapMiB)}`,
      {
        codec_process_memory_limit_bytes: javaScriptWorkerMemoryLimitBytes(
          this.limits.codecHeapMiB,
        ),
      },
      {
        limit: sourceMapBudgetLimit("codec_heap_mib", this.limits.codecHeapMiB),
        capturedOutput: {
          stdout: "",
          stderr: snapshot.stderr.text,
          truncated:
            snapshot.diagnosticTruncated === true ||
            !(this.#supervisor?.observedOutputClose() ?? false),
        },
      },
    );
  }

  /** Current ownership, independent of historical cleanup diagnostics. */
  get cleanupResources(): readonly string[] {
    return [
      ...(this.#supervisor === undefined ? [] : [this.#runId]),
      ...(this.#runtime === undefined ? [] : [this.#runtime.path]),
    ];
  }

  async close(): Promise<ProviderCleanupError | undefined> {
    const failures: string[] = [];
    let processReleased = this.#supervisor === undefined;
    if (this.#supervisor !== undefined) {
      const stopped = await this.#supervisor.stop();
      if (stopped.status === "incomplete") failures.push(stopped.reason);
      else {
        processReleased = true;
        this.#supervisor = undefined;
      }
    }
    if (processReleased && this.#runtime !== undefined) {
      try {
        await this.#runtime.close();
        this.#runtime = undefined;
      } catch (cause: unknown) {
        failures.push(errorMessage(cause));
      }
    }
    if (failures.length === 0) {
      this.#cleanupRelease?.confirm();
      this.#cleanupRelease = undefined;
      return undefined;
    }
    const failure = new SourceMapCleanupFailure(this.cleanupResources, {
      map_path: this.path,
      cleanup_failures: failures,
      codec_pid: this.#supervisor?.launch.process.pid ?? null,
    }).bindCleanupResourceOwner(this);
    return (this.#cleanupRelease ??= new AnalysisCleanupRelease()).bind(
      failure,
    );
  }
}
