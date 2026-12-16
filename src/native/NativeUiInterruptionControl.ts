import { addAbortListener } from "node:events";
import type { AnalysisPartialObservation } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisTimeoutError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import {
  DEFAULT_NATIVE_UI_DEADLINE_MS,
  nativeDeadlineRecovery,
} from "../domain/native/nativeDeadlines.js";

type Interruption =
  | { readonly kind: "caller"; readonly reason: unknown }
  | { readonly kind: "deadline"; readonly reason: unknown };

/** Tracks whether the caller or the owned operation deadline stopped UI work. */
export class NativeUiInterruptionControl {
  readonly signal: AbortSignal;
  #controller = new AbortController();
  #interruption: Interruption | undefined;
  #callerListener: ReturnType<typeof addAbortListener> | undefined;
  #deadlineListener: ReturnType<typeof addAbortListener> | undefined;
  #deadline: AbortSignal;
  #deadlineMs: number;

  /** Selected `native_ui_deadline_ms`, including the omitted default. */
  get deadlineMs(): number {
    return this.#deadlineMs;
  }

  constructor(
    caller: AbortSignal | undefined,
    deadline: AbortSignal,
    deadlineMs = DEFAULT_NATIVE_UI_DEADLINE_MS,
  ) {
    this.#deadline = deadline;
    this.#deadlineMs = deadlineMs;
    this.signal = this.#controller.signal;

    // Match AbortSignal.any's iterable priority when both are already aborted.
    if (caller?.aborted) this.#interrupt("caller", caller.reason);
    else if (deadline.aborted) this.#interrupt("deadline", deadline.reason);
    else {
      if (caller !== undefined)
        this.#callerListener = addAbortListener(caller, () => {
          this.#interrupt("caller", caller.reason);
        });
      this.#deadlineListener = addAbortListener(deadline, () => {
        this.#interrupt("deadline", deadline.reason);
      });
    }
  }

  /**
   * A helper subprocess reached the selected deadline before the abort signal
   * settled. Caller cancellation already recorded on this control stays primary.
   */
  deadlineFailure(
    operation: string,
    partialObservation?: AnalysisPartialObservation,
  ): AnalysisTimeoutError | AnalysisCancelledError {
    return this.#errorFor(
      this.#interrupt("deadline", this.#deadline.reason),
      operation,
      partialObservation,
    );
  }

  error(
    operation: string,
    partialObservation?: AnalysisPartialObservation,
  ): AnalysisCancelledError | AnalysisTimeoutError | undefined {
    const interruption = this.#interruption;
    return interruption === undefined
      ? undefined
      : this.#errorFor(interruption, operation, partialObservation);
  }

  #errorFor(
    interruption: Interruption,
    operation: string,
    partialObservation: AnalysisPartialObservation | undefined,
  ): AnalysisCancelledError | AnalysisTimeoutError {
    return interruption.kind === "deadline"
      ? new AnalysisTimeoutError(operation, this.#deadlineMs, {
          cause: interruption.reason,
          partialObservation,
          ...nativeDeadlineRecovery({
            timeoutMs: this.#deadlineMs,
            parameter: "native_ui_deadline_ms",
            defaultMs: DEFAULT_NATIVE_UI_DEADLINE_MS,
            phase: "native UI observation deadline",
            detail: " A partial observation may already be retained.",
            unchanged:
              "The 67108864-byte scenario output allowance and the 180000 ms cap on one wait step have no runtime override.",
          }),
        })
      : cancelledBy(operation, carriedReason(interruption.reason), {
          partialObservation,
        });
  }

  dispose(): void {
    this.#callerListener?.[Symbol.dispose]();
    this.#deadlineListener?.[Symbol.dispose]();
  }

  /** Record the first interruption; a later one leaves it primary. */
  #interrupt(kind: Interruption["kind"], reason: unknown): Interruption {
    if (this.#interruption !== undefined) return this.#interruption;
    const interruption = { kind, reason };
    this.#interruption = interruption;
    this.#controller.abort(reason);
    return interruption;
  }
}
