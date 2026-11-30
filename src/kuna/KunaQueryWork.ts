import { readRuntimeSetting } from "../config/runtimeAnalysisSettings.js";
import type {
  AnalysisCapturedOutput,
  AnalysisError,
} from "../domain/analysisErrorBase.js";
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
import {
  KUNA_DIAGNOSTIC_BYTES,
  KUNA_FUNCTION_TEXT_BYTES,
} from "./KunaLimits.js";
import { kunaFunctionDeadline } from "./KunaConfiguration.js";
import { capturedKunaOutput } from "./KunaCommand.js";
import {
  KUNA_FUNCTION_FLOW_OPERATION,
  kunaFlowWindowEnd,
  parseKunaFunctionFlow,
  type KunaFlowEntry,
  type KunaFunctionFlow,
} from "./KunaFlowFiles.js";
import type { KunaInstallation } from "./KunaInstallation.js";
import { kunaUnavailable } from "./KunaUnavailable.js";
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
    const retainCapture = (
      failure: AnalysisError,
      capture: AnalysisCapturedOutput | undefined,
    ) => {
      if (capture !== undefined)
        failure.retainCapturedOutput({
          ...capture,
          stdout_bytes: reader.consumedBytes,
          truncated: capture.truncated || reader.consumedBytes > 0,
        });
      return err(failure);
    };
    if (run.ok) {
      const parsed = reader.finish(run.value.input);
      return parsed.ok
        ? parsed
        : retainCapture(parsed.error, capturedKunaOutput(run.value));
    }
    const rejection = reader.rejection;
    if (
      rejection !== undefined &&
      run.error instanceof AnalysisCancelledError &&
      !run.error.cleanupIncomplete &&
      !signal.aborted
    )
      return retainCapture(rejection, run.error.capturedOutput);
    if (
      run.error instanceof AnalysisResourceConstraintError &&
      run.error.resource === "memory"
    )
      retain(run.error);
    return run;
  }

  /** Acquire one bounded raw-pcode walk over an admitted inventory entry. */
  functionFlow(
    installation: KunaInstallation,
    entry: KunaFlowEntry,
    signal?: AbortSignal,
  ): Promise<Result<KunaFunctionFlow, AnalysisError>> {
    const owner =
      signal === undefined
        ? this.lifetime.signal
        : AbortSignal.any([this.lifetime.signal, signal]);
    return this.lifetime.own(this.#functionFlow(installation, entry, owner));
  }

  async #functionFlow(
    installation: KunaInstallation,
    entry: KunaFlowEntry,
    signal: AbortSignal,
  ): Promise<Result<KunaFunctionFlow, AnalysisError>> {
    const operation = KUNA_FUNCTION_FLOW_OPERATION;
    if (signal.aborted) return err(cancelledBy(operation, signal));
    if (kunaFlowWindowEnd(entry) === null)
      return err(
        kunaUnavailable(
          operation,
          "Kuna has no usable inventory extent to bound this flow walk.",
        ),
      );
    const deadline = readRuntimeSetting(() =>
      kunaFunctionDeadline(installation.configuration),
    );
    if (!deadline.ok) return deadline;
    const run = await this.run({
      installation,
      operation,
      deadline: deadline.value,
      functionFlow: true,
      outputBytes: KUNA_FUNCTION_TEXT_BYTES,
      signal,
      arguments: (input) => [
        "raw-pcode",
        input,
        entry.address,
        "--addr",
        "--follow",
        "--json",
        "--bytes",
        String(entry.size),
      ],
    });
    if (!run.ok) return run;
    const parsed = parseKunaFunctionFlow(
      run.value.stdout.text,
      run.value.input,
      entry,
      run.value.exitCode,
    );
    return parsed.ok
      ? parsed
      : err(parsed.error.retainCapturedOutput(capturedKunaOutput(run.value)));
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
