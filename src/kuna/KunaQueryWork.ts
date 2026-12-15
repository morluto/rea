import { readRuntimeSetting } from "../config/runtimeAnalysisSettings.js";
import { kunaProjectDeadline } from "./KunaConfiguration.js";
import type { KunaInstallation } from "./KunaInstallation.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisResourceConstraintError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import { SharedStartupAttempt } from "../process/SharedStartupAttempt.js";
import {
  DEFAULT_REGEX_MATCHING_DEADLINE,
  type RegexMatchingDeadline,
} from "../config/regexMatchingDeadline.js";
import {
  DEFAULT_REGEX_WORKER_HEAP_REQUEST,
  type RegexWorkerHeapRequest,
} from "../config/regexWorkerHeapRequest.js";
import { matchRegexValues } from "../process/RegexMatcher.js";
import type { KunaJsonDocumentReader } from "./KunaJsonStream.js";
import { KUNA_DIAGNOSTIC_BYTES } from "./KunaLimits.js";
import { KunaRunSlots } from "./KunaRunSlots.js";
import type {
  KunaTargetCommands,
  KunaTargetCommandRequest,
  KunaTargetCommandSnapshot,
} from "./KunaTargetCommands.js";

/** One shared producer; individual callers own only their wait. */
export type KunaPendingQuery<T> = SharedStartupAttempt<
  Result<T, AnalysisError>
>;

type RegexQuery = Omit<Parameters<typeof matchRegexValues>[0], "values"> & {
  readonly values: () => readonly string[];
};

/** Shared admission, cancellation and cleanup for session metadata queries. */
export class KunaQueryWork {
  readonly #nativeSlots = new KunaRunSlots(1);
  readonly #regexSlots = new KunaRunSlots(1);

  constructor(
    private readonly commands: KunaTargetCommands,
    private readonly lifetime: {
      readonly signal: AbortSignal;
      readonly own: <T>(work: Promise<T>) => Promise<T>;
      readonly runSlots: KunaRunSlots;
    },
    private readonly deadline: RegexMatchingDeadline = DEFAULT_REGEX_MATCHING_DEADLINE,
    private readonly heapRequest: RegexWorkerHeapRequest = DEFAULT_REGEX_WORKER_HEAP_REQUEST,
  ) {}

  /** Unproven process cleanup retains both leases in the native command owner. */
  async run(
    request: Omit<KunaTargetCommandRequest, "releaseRun">,
  ): Promise<Result<KunaTargetCommandSnapshot, AnalysisError>> {
    const local = await this.#nativeSlots.acquire(request.signal);
    if (local === undefined)
      return err(cancelledBy(request.operation, request.signal));
    let release: (() => void) | undefined;
    try {
      const foreground = await this.lifetime.runSlots.acquire(request.signal);
      if (foreground === undefined) {
        local();
        return err(cancelledBy(request.operation, request.signal));
      }
      release = () => {
        foreground();
        local();
      };
      return await this.commands.run({ ...request, releaseRun: release });
    } catch (cause: unknown) {
      if (release === undefined) local();
      else release();
      throw cause;
    }
  }

  /**
   * Run a whole-program command whose stdout `reader` validates as it
   * arrives. A rejected document stops Kuna and reports why; diagnostics
   * beyond their buffer recur for this target and executable, so they are
   * passed to `retain` for the session to keep.
   */
  async scan<Parsed>(
    request: Omit<
      KunaTargetCommandRequest,
      "releaseRun" | "outputBytes" | "stdout" | "signal"
    >,
    reader: KunaJsonDocumentReader<Parsed>,
    signal: AbortSignal,
    retain: (failure: AnalysisError) => void,
  ): Promise<Result<Parsed, AnalysisError>> {
    const run = await this.run({
      ...request,
      outputBytes: KUNA_DIAGNOSTIC_BYTES,
      stdout: reader,
      signal: AbortSignal.any([signal, reader.rejected]),
    });
    if (run.ok) return reader.finish(run.value.input);
    const rejection = reader.rejection;
    if (
      rejection !== undefined &&
      run.error instanceof AnalysisCancelledError &&
      !signal.aborted
    )
      return err(rejection);
    if (
      run.error instanceof AnalysisResourceConstraintError &&
      run.error.resource === "memory"
    )
      retain(run.error);
    return run;
  }

  /** Bound inventory copies and regex workers; close cancels and drains both. */
  match(input: RegexQuery): ReturnType<typeof matchRegexValues> {
    const signal = AbortSignal.any([
      this.lifetime.signal,
      ...(input.signal === undefined ? [] : [input.signal]),
    ]);
    return this.lifetime.own(this.#match(input, signal));
  }

  async #match(
    input: RegexQuery,
    signal: AbortSignal,
  ): ReturnType<typeof matchRegexValues> {
    const release = await this.#regexSlots.acquire(signal);
    if (release === undefined) return err(cancelledBy(input.operation, signal));
    try {
      return await matchRegexValues({
        ...input,
        values: input.values(),
        signal,
        deadline: input.deadline ?? this.deadline,
        heapRequest: input.heapRequest ?? this.heapRequest,
      });
    } finally {
      release();
    }
  }

  start<T>(
    load: (signal: AbortSignal) => Promise<Result<T, AnalysisError>>,
    accept: (value: T) => void,
  ): KunaPendingQuery<T> {
    const pending = new SharedStartupAttempt(
      (signal) => this.lifetime.own(load(signal)),
      this.lifetime.signal,
    );
    void pending.promise.then(
      (result) => {
        if (result.ok && !pending.signal.aborted) accept(result.value);
      },
      () => {},
    );
    return pending;
  }

  async wait<T>(
    pending: KunaPendingQuery<T>,
    signal: AbortSignal | undefined,
    operation: string,
  ): Promise<Result<T, AnalysisError>> {
    const waited = await pending.wait(signal);
    if (waited.status === "completed") return waited.value;
    // Final departure retains all producer failures, including a typed
    // cancellation with captured facts or incomplete cleanup.
    if (waited.status === "stopped" && !waited.value.ok) return waited.value;
    return err(cancelledBy(operation, carriedReason(signal?.reason)));
  }

  /** Retire abandoned work before retrying, retaining its physical failures. */
  async retire<T>(
    pending: KunaPendingQuery<T>,
    signal: AbortSignal | undefined,
    operation: string,
  ): Promise<Result<null, AnalysisError>> {
    const result = await this.wait(pending, signal, operation);
    if (
      !result.ok &&
      (!(result.error instanceof AnalysisCancelledError) ||
        result.error.cleanupIncomplete)
    )
      return result;
    return signal?.aborted ? err(cancelledBy(operation, signal)) : ok(null);
  }
}

/** Keep one validated scan or deterministic buffer failure for a session. */
export class KunaSessionScan<Value> {
  #retained: Result<Value, AnalysisError> | undefined;
  #pending: KunaPendingQuery<Value> | undefined;

  constructor(
    private readonly work: KunaQueryWork,
    private readonly request: Pick<
      KunaTargetCommandRequest,
      "operation" | "arguments"
    > & {
      readonly reader: () => KunaJsonDocumentReader<Value>;
    },
  ) {}

  async load(
    installation: KunaInstallation,
    operation: string,
    signal: AbortSignal | undefined,
  ): Promise<Result<Value, AnalysisError>> {
    if (this.#retained !== undefined)
      return this.#retained.ok
        ? ok(this.#retained.value)
        : err(this.#retained.error);
    if (this.#pending?.signal.aborted === true) {
      const retired = await this.work.retire(this.#pending, signal, operation);
      if (!retired.ok) return retired;
      return this.load(installation, operation, signal);
    }
    if (this.#pending === undefined) {
      // Read in the requesting operation's snapshot, refused as a value.
      const deadline = readRuntimeSetting(() =>
        kunaProjectDeadline(installation.configuration),
      );
      if (!deadline.ok) return deadline;
      const pending = this.work.start<Value>(
        (producerSignal) =>
          this.work.scan(
            {
              installation,
              operation: this.request.operation,
              arguments: this.request.arguments,
              deadline: deadline.value,
            },
            this.request.reader(),
            producerSignal,
            (failure) => {
              this.#retained = err(failure);
            },
          ),
        (value) => {
          this.#retained = ok(value);
        },
      );
      this.#pending = pending;
      const release = () => {
        if (this.#pending === pending) this.#pending = undefined;
      };
      void pending.promise.then(release, release);
    }
    return this.work.wait(this.#pending, signal, operation);
  }

  /** Drop retained facts only after session-owned work has drained. */
  clear(): void {
    this.#retained = undefined;
    this.#pending = undefined;
  }
}
