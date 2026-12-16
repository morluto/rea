import { ProcessAdmissionError } from "./ProcessAdmissionError.js";
import { PrivateRuntimeRoot } from "./PrivateRuntimeRoot.js";
import type { Readable, Writable } from "node:stream";
import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
  type OwnedProviderProcessSpawnOptions,
  type ProviderProcessSupervisorOptions,
  type ProviderProcessStopResult,
  type ProviderProcessOutputTokenOptions,
} from "./ProviderProcess.js";
import {
  cleanupOwnedProcessGroup,
  type ProcessInspectionDiagnostic,
} from "./ProcessOwnership.js";
import type {
  AnalysisCleanupReleaseClaim,
  AnalysisCleanupResourceOwner,
  AnalysisError,
} from "../domain/analysisErrorBase.js";
import { errorMessage } from "../kernel/errorMessage.js";

export interface OwnedWorkerRuntimeOptions {
  readonly rootPrefix: string;
  readonly launcher?: typeof spawnOwnedProviderProcess;
  readonly supervisorOptions?: ProviderProcessSupervisorOptions &
    ProviderProcessOutputTokenOptions;
  /** Report request-stream failure at the lifecycle owner observation point. */
  readonly onInputFailure?: (cause: Error) => void;
  /** Let a higher-level owner release its dependent resources before this root. */
  readonly retryCleanup?: () => Promise<void>;
  /** Host that retries this runtime. Omitted runtimes share the process registry. */
  readonly cleanupRegistry?: WorkerCleanupRegistry;
}

/** A resource owner that can retry its own retained cleanup. */
export interface RetainedWorkerCleanup {
  retryRetainedCleanup(): Promise<void>;
}

/** Retained worker resources one host retries before admitting another child. */
export class WorkerCleanupRegistry {
  readonly #pending = new Set<RetainedWorkerCleanup>();

  has(runtime: RetainedWorkerCleanup): boolean {
    return this.#pending.has(runtime);
  }

  add(runtime: RetainedWorkerCleanup): void {
    this.#pending.add(runtime);
  }

  delete(runtime: RetainedWorkerCleanup): void {
    this.#pending.delete(runtime);
  }

  async retry(except?: RetainedWorkerCleanup): Promise<void> {
    const failures: unknown[] = [];
    for (const owner of [...this.#pending]) {
      if (owner === except) continue;
      try {
        await owner.retryRetainedCleanup();
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        "Owned worker cleanup remains incomplete",
      );
  }
}

/** Runtimes that were not given a host registry. */
export const processWorkerCleanup = new WorkerCleanupRegistry();

export class OwnedWorkerRuntimeCleanupError extends Error {
  readonly #cleanupEpoch: OwnedWorkerRuntimeCleanupEpoch | undefined;
  readonly inspection: ProcessInspectionDiagnostic | undefined;

  constructor(
    readonly cleanupResources: readonly string[],
    readonly processId: number | null,
    message: string,
    cleanupEpoch: OwnedWorkerRuntimeCleanupEpoch | undefined,
    options?: ErrorOptions & {
      readonly inspection?: ProcessInspectionDiagnostic;
    },
  ) {
    super(message, options);
    this.name = "OwnedWorkerRuntimeCleanupError";
    this.#cleanupEpoch = cleanupEpoch;
    this.inspection = options?.inspection;
  }

  bindCleanupFailure(error: AnalysisError): void {
    bindCleanupOwner(error, this.#cleanupEpoch);
  }
}

/**
 * A root's cleanup attribution is stable even after this runtime is reused.
 * Errors read its release when asked; release is never pushed to them.
 */
class OwnedWorkerRuntimeCleanupEpoch implements AnalysisCleanupReleaseClaim {
  #released = false;
  #runId: string | undefined;

  constructor(readonly rootPath: string) {}

  get cleanupReleased(): boolean {
    return this.#released;
  }

  get cleanupResources(): readonly string[] {
    return this.#released
      ? []
      : [...(this.#runId === undefined ? [] : [this.#runId]), this.rootPath];
  }

  setRunId(runId: string | undefined): void {
    if (!this.#released) this.#runId = runId;
  }

  release(): void {
    this.#released = true;
  }
}

/** A runtime without a retained root has nothing left to release. */
const releasedCleanupOwner = {
  cleanupResources: [],
  cleanupReleased: true,
} as const satisfies AnalysisCleanupReleaseClaim & AnalysisCleanupResourceOwner;

/** Attribute an error to the root epoch whose release completes its cleanup. */
const bindCleanupOwner = (
  error: AnalysisError,
  epoch: OwnedWorkerRuntimeCleanupEpoch | undefined,
): void => {
  const owner = epoch ?? releasedCleanupOwner;
  error.bindCleanupResourceOwner(owner);
  error.bindCleanupReleaseClaim(owner);
};

/** Own the private root and process lifecycle shared by sequential workers. */
export class OwnedWorkerRuntime {
  readonly #registry: WorkerCleanupRegistry;

  #root: PrivateRuntimeRoot | undefined;
  #cleanupEpoch: OwnedWorkerRuntimeCleanupEpoch | undefined;
  #supervisor: ProviderProcessSupervisor | undefined;
  #acquisition: Promise<void> | undefined;
  #cleanupRetryAttempt: Promise<void> | undefined;
  #stopAttempt: Promise<ProviderProcessStopResult> | undefined;
  #closeAttempt: Promise<void> | undefined;
  #closing = false;
  #retryingCleanup = false;
  #closed = false;
  #lastRunId: string | undefined;
  #terminalCloseRequested = false;
  #inputFailure: Error | undefined;
  #launchFailure: { readonly cause: unknown } | undefined;
  #stdinGeneration = 0;
  readonly #stdoutListeners = new Set<{
    readonly stream: Readable;
    readonly listener: (chunk: Buffer | string) => void;
  }>();

  constructor(readonly options: OwnedWorkerRuntimeOptions) {
    this.#registry = options.cleanupRegistry ?? processWorkerCleanup;
  }

  get rootPath(): string | undefined {
    return this.#root?.path;
  }

  /** Exposes the exact supervisor so consumers retain their protocol policy. */
  get supervisor(): ProviderProcessSupervisor | undefined {
    return this.#supervisor;
  }

  get cleanupResources(): readonly string[] | undefined {
    const resources = [
      ...(this.#supervisor === undefined
        ? []
        : [this.#supervisor.launch.ownership?.runId ?? this.#lastRunId]),
      ...(this.#root === undefined ? [] : [this.#root.path]),
    ].filter((resource): resource is string => resource !== undefined);
    return resources.length === 0 ? [] : resources;
  }

  /** Whether this exact owner still retains an unconfirmed resource release. */
  get hasPendingCleanup(): boolean {
    return this.#registry.has(this);
  }

  /** First error observed on the current child's request stream, if any. */
  get inputFailure(): Error | undefined {
    return this.#inputFailure;
  }

  /** Failure observed at the current launcher call, without reclassifying its cause. */
  get launchFailure(): { readonly cause: unknown } | undefined {
    return this.#launchFailure;
  }

  /** Keep a returned typed cleanup error live until this exact owner releases. */
  bindCleanupFailure(error: AnalysisError): void {
    bindCleanupOwner(error, this.#cleanupEpoch);
  }

  /** Mark this still-owned runtime for retry before any consumer starts a child. */
  retainForCleanup(): void {
    this.#registry.add(this);
  }

  /** Retry every retained runtime in this host's registry. */
  retryCohort(): Promise<void> {
    return this.#registry.retry();
  }

  /** Called by the owning registry. Not a process-wide sweep. */
  retryRetainedCleanup(): Promise<void> {
    return this.#retryPending();
  }

  /** Retry runtimes left on the process registry by owners that named no host. */
  static async retryPending(except?: OwnedWorkerRuntime): Promise<void> {
    await processWorkerCleanup.retry(except);
  }

  /**
   * Acquire one child and let the protocol owner complete its own handshake.
   * Close waits for this entire callback, including a late handshake.
   */
  start(
    spawnOptions: Omit<OwnedProviderProcessSpawnOptions, "cwd">,
    initialize?: (supervisor: ProviderProcessSupervisor) => Promise<void>,
  ): Promise<void> {
    if (
      this.#terminalCloseRequested ||
      (this.#closing && !this.#retryingCleanup)
    )
      return Promise.reject(new ProcessAdmissionError("runtime_closing"));
    if (this.#acquisition !== undefined) return this.#acquisition;
    if (this.#retryingCleanup && this.#closeAttempt !== undefined)
      return this.#closeAttempt.then(() =>
        this.start(spawnOptions, initialize),
      );
    if (this.#supervisor !== undefined && !this.#registry.has(this))
      return Promise.resolve();
    if (this.options.retryCleanup !== undefined && this.#registry.has(this))
      return this.#retryOwnedCleanup().then(() => {
        if (this.#terminalCloseRequested || this.#closing)
          throw new ProcessAdmissionError("runtime_closing");
        return this.start(spawnOptions, initialize);
      });
    const ownRetry = this.#registry.has(this)
      ? this.#retryPending()
      : Promise.resolve();
    this.#launchFailure = undefined;
    const acquisition = ownRetry.then(async () => {
      if (this.#terminalCloseRequested || this.#closing)
        throw new ProcessAdmissionError("runtime_closing");
      if (this.#closed) this.#closed = false;
      await this.#start(spawnOptions, initialize);
    });
    this.#acquisition = acquisition;
    void acquisition
      .finally(() => {
        if (this.#acquisition === acquisition) this.#acquisition = undefined;
      })
      .catch(() => undefined);
    return acquisition;
  }

  /** Attach protocol stdout while ensuring it is detached before process stop. */
  onStdout(listener: (chunk: Buffer | string) => void): void {
    const stream = this.#supervisor?.launch.process.stdout;
    if (stream === null || stream === undefined)
      throw new ProcessAdmissionError("stdout_missing");
    stream.on("data", listener);
    this.#stdoutListeners.add({ stream, listener });
  }

  stop(): Promise<ProviderProcessStopResult> {
    if (this.#stopAttempt !== undefined) return this.#stopAttempt;
    const attempt = beginCleanup<ProviderProcessStopResult>(
      (pending) => {
        this.#stopAttempt = pending;
      },
      () => this.#stop(),
    );
    void attempt
      .finally(() => {
        if (this.#stopAttempt === attempt) this.#stopAttempt = undefined;
      })
      .catch(() => undefined);
    return attempt;
  }

  /** Stop the exact child before releasing its root; every failure is retryable. */
  close(): Promise<void> {
    this.#terminalCloseRequested = true;
    this.#closing = true;
    if (this.#closed) return Promise.resolve();
    return this.#ensureCloseAttempt();
  }

  #ensureCloseAttempt(): Promise<void> {
    if (this.#closeAttempt !== undefined) return this.#closeAttempt;
    const attempt = beginCleanup<void>(
      (pending) => {
        this.#closeAttempt = pending;
      },
      () => this.#close(),
    );
    void attempt
      .finally(() => {
        if (this.#closeAttempt === attempt) this.#closeAttempt = undefined;
      })
      .catch(() => undefined);
    return attempt;
  }

  async #retryPending(): Promise<void> {
    if (this.options.retryCleanup !== undefined)
      return this.#retryOwnedCleanup();
    if (this.#terminalCloseRequested) return this.close();
    this.#retryingCleanup = true;
    this.#closing = true;
    const attempt = this.#ensureCloseAttempt();
    try {
      await attempt;
      if (!this.#terminalCloseRequested) {
        this.#closed = false;
        this.#closing = false;
      }
    } catch (cause: unknown) {
      if (!this.#terminalCloseRequested) this.#closing = false;
      throw cause;
    } finally {
      this.#retryingCleanup = false;
    }
  }

  #retryOwnedCleanup(): Promise<void> {
    if (this.#cleanupRetryAttempt !== undefined)
      return this.#cleanupRetryAttempt;
    const attempt = Promise.resolve()
      .then(() => this.options.retryCleanup?.())
      .then(() => {
        if (this.#registry.has(this))
          throw this.#cleanupError(
            "Higher-level cleanup retry returned while ownership remains pending",
          );
      });
    this.#cleanupRetryAttempt = attempt;
    void attempt
      .finally(() => {
        if (this.#cleanupRetryAttempt === attempt)
          this.#cleanupRetryAttempt = undefined;
      })
      .catch(() => undefined);
    return attempt;
  }

  async #start(
    spawnOptions: Omit<OwnedProviderProcessSpawnOptions, "cwd">,
    initialize:
      | ((supervisor: ProviderProcessSupervisor) => Promise<void>)
      | undefined,
  ): Promise<void> {
    await this.#registry.retry(this);
    if (this.#closing) throw new ProcessAdmissionError("runtime_closing");
    this.#root ??= await PrivateRuntimeRoot.create({
      prefix: this.options.rootPrefix,
    });
    this.#cleanupEpoch ??= new OwnedWorkerRuntimeCleanupEpoch(this.#root.path);
    if (this.#closing) throw new ProcessAdmissionError("runtime_closing");
    this.#lastRunId = spawnOptions.runId;
    let spawned: Awaited<ReturnType<typeof spawnOwnedProviderProcess>>;
    try {
      spawned = await (this.options.launcher ?? spawnOwnedProviderProcess)({
        ...spawnOptions,
        cwd: this.#root.path,
      });
    } catch (cause: unknown) {
      this.#launchFailure = { cause };
      throw cause;
    }
    this.#inputFailure = undefined;
    this.#observeStdin(spawned.process.stdin);
    this.#cleanupEpoch.setRunId(spawned.ownership?.runId ?? spawnOptions.runId);
    this.#supervisor = new ProviderProcessSupervisor(
      {
        ...spawned,
        ownsProcessLifetime: true,
        cleanup:
          spawned.cleanup ??
          (() => cleanupOwnedProcessGroup(spawned.ownership)),
      },
      this.options.supervisorOptions,
    );
    // A close may have begun while spawn was pending. Adopt the process first;
    // close waits for this acquisition and then stops the exact adopted owner.
    if (this.#closing) throw new ProcessAdmissionError("runtime_closing");
    await initialize?.(this.#supervisor);
    if (this.#closing) throw new ProcessAdmissionError("runtime_closing");
  }

  async #stop(): Promise<ProviderProcessStopResult> {
    const acquisition = this.#acquisition;
    if (acquisition !== undefined) await acquisition.catch(() => undefined);
    const supervisor = this.#supervisor;
    if (supervisor === undefined) return { status: "already-exited" };
    this.#detachStdout();
    const stopped = await supervisor.stop();
    if (stopped.status === "incomplete") {
      this.#registry.add(this);
      const stdin = supervisor.launch.process.stdin;
      if (
        stdin !== undefined &&
        stdin !== null &&
        !stdin.destroyed &&
        !stdin.writableEnded
      ) {
        try {
          stdin.end();
        } catch {
          // Closing stdin is cooperative only; retain the original stop failure.
        }
      }
      return stopped;
    }
    supervisor.dispose();
    this.#supervisor = undefined;
    this.#cleanupEpoch?.setRunId(undefined);
    return stopped;
  }

  async #close(): Promise<void> {
    const acquisition = this.#acquisition;
    if (acquisition !== undefined) await acquisition.catch(() => undefined);
    const stopped = await this.stop();
    if (stopped.status === "incomplete")
      throw this.#cleanupError(
        stopped.reason,
        undefined,
        stopped.cleanupResult?.inspection,
      );
    if (this.#root !== undefined) {
      try {
        await this.#root.close();
        this.#root = undefined;
        this.#cleanupEpoch?.release();
        this.#cleanupEpoch = undefined;
      } catch (cause: unknown) {
        this.#registry.add(this);
        throw this.#cleanupError(errorMessage(cause), cause);
      }
    }
    this.#closed = true;
    this.#registry.delete(this);
  }

  #detachStdout(): void {
    for (const { stream, listener } of this.#stdoutListeners)
      stream.off("data", listener);
    this.#stdoutListeners.clear();
  }

  #observeStdin(stream: Writable | null | undefined): void {
    if (stream === null || stream === undefined) return;
    const generation = ++this.#stdinGeneration;
    const onError = (cause: unknown): void => {
      if (
        generation !== this.#stdinGeneration ||
        this.#inputFailure !== undefined
      )
        return;
      this.#inputFailure =
        cause instanceof Error
          ? cause
          : new ProcessAdmissionError("request_stream_failed", undefined, {
              cause,
            });
      this.options.onInputFailure?.(this.#inputFailure);
    };
    const onClose = (): void => {
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    stream.on("error", onError);
    stream.once("close", onClose);
  }

  #cleanupError(
    reason: string,
    cause?: unknown,
    inspection?: ProcessInspectionDiagnostic,
  ): OwnedWorkerRuntimeCleanupError {
    const resources = this.cleanupResources ?? [];
    return new OwnedWorkerRuntimeCleanupError(
      resources,
      this.#supervisor?.launch.process.pid ?? null,
      reason,
      this.#cleanupEpoch,
      {
        ...(cause === undefined ? {} : { cause }),
        ...(inspection === undefined ? {} : { inspection }),
      },
    );
  }
}

/** Publish before callbacks can reenter, but capture acquisition before start registers its own promise. */
function beginCleanup<T>(
  publish: (pending: Promise<T>) => void,
  run: () => Promise<T>,
): Promise<T> {
  let begin!: () => void;
  const pending = new Promise<T>((resolve, reject) => {
    begin = () => {
      void run().then(resolve, reject);
    };
  });
  publish(pending);
  begin();
  return pending;
}
