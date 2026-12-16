import { err, type Result } from "../domain/result.js";
import {
  AbortedWait,
  waitForAbortable,
  waitForRetainedResult,
} from "../process/AbortablePromise.js";
import { SharedStartupAttempt } from "../process/SharedStartupAttempt.js";

/** What a caller that waited on a close does next. */
export type AfterCloseStartAction<Started, Failure> =
  | { readonly kind: "retry" }
  | { readonly kind: "return"; readonly result: Result<Started, Failure> };

/** Facts about a failed attempt, read once the coordinator has applied its slot policy. */
export interface StartupFailureObservation {
  /** The failed attempt still held the startup slot. */
  readonly isCurrent: boolean;
  /** The coordinator emptied the slot, so a later start may launch. */
  readonly cleared: boolean;
}

/** A close's view of the startup it interrupted. */
export interface StartupCloseHandoff {
  /** Resolves when the interrupted attempt settles, even if it rejects. */
  readonly settle: () => Promise<void>;
  /** Empties the slot only if it still holds the interrupted attempt. */
  readonly release: () => void;
}

/** Provider policy for one bridge client; the coordinator never inspects failures itself. */
export interface BridgeStartupCallbacks<Started, Failure, CloseOutcome> {
  readonly runStartup: (
    signal: AbortSignal,
  ) => Promise<Result<Started, Failure>>;
  /** Consulted only when no attempt exists, for example a recorded deadline. */
  readonly beforeNewStartup?: () => Failure | undefined;
  /** `aborted` is present when the wait lost to an abort that carried a reason. */
  readonly cancelWait: (
    signal: AbortSignal | undefined,
    aborted?: AbortedWait,
  ) => Failure;
  /** The failure left cleanup incomplete, so no retry may relaunch over it. */
  readonly blocksRestart: (failure: Failure) => boolean;
  /** Keep a restart-blocking attempt in the slot, or empty it and let provider state decide. */
  readonly retainBlockedAttempt: boolean;
  /** Side effects only; runs after the slot policy was applied. */
  readonly onStartupFailure?: (
    failure: Failure,
    observation: StartupFailureObservation,
  ) => void;
  /** The startup promise rejected instead of returning a failure. */
  readonly onStartupRejection?: (cause: unknown) => void;
  /** The provider owns the close promise; the coordinator only waits on it. */
  readonly activeClose: () => Promise<CloseOutcome> | undefined;
  readonly afterClose: (
    outcome: CloseOutcome,
  ) => AfterCloseStartAction<Started, Failure>;
  /** Without it, a rejected close propagates to the caller. */
  readonly onCloseRejected?: (cause: unknown) => Failure;
}

/**
 * Single-flight bridge startup and the wait for an active close.
 * `SharedStartupAttempt` still owns waiters and cancellation; close execution
 * and failure construction stay in the provider client.
 */
export class BridgeStartupCoordinator<Started, Failure, CloseOutcome> {
  readonly #callbacks: BridgeStartupCallbacks<Started, Failure, CloseOutcome>;
  #startupAttempt: SharedStartupAttempt<Result<Started, Failure>> | undefined;

  constructor(
    callbacks: BridgeStartupCallbacks<Started, Failure, CloseOutcome>,
  ) {
    this.#callbacks = callbacks;
  }

  /** Read from the attempt itself; there is no separate readiness flag. */
  get startupSucceeded(): boolean {
    const startup = this.#startupAttempt?.settlement;
    return startup?.status === "completed" && startup.value.ok;
  }

  /** The slot is populated: in flight, succeeded, or a retained failure. */
  get hasStartupAttempt(): boolean {
    return this.#startupAttempt !== undefined;
  }

  get startupPending(): boolean {
    return this.#startupAttempt !== undefined && !this.#startupAttempt.settled;
  }

  start(signal?: AbortSignal): Promise<Result<Started, Failure>> {
    if (signal?.aborted === true)
      return Promise.resolve(err(this.#callbacks.cancelWait(signal)));
    const closing = this.#callbacks.activeClose();
    if (closing !== undefined) return this.#waitForClose(closing, signal);
    const current = this.#startupAttempt;
    if (current !== undefined)
      return current.signal.aborted
        ? this.#retryAfterAbortedStartup(current, signal)
        : this.#waitForStartup(current, signal);
    const preFailure = this.#callbacks.beforeNewStartup?.();
    if (preFailure !== undefined) return Promise.resolve(err(preFailure));
    const attempt = new SharedStartupAttempt((startupSignal) =>
      this.#callbacks.runStartup(startupSignal),
    );
    this.#startupAttempt = attempt;
    this.#observeAttempt(attempt);
    return this.#waitForStartup(attempt, signal);
  }

  /** Abort the active startup for a close, and hand back how to await and release it. */
  abortForClose(): StartupCloseHandoff {
    const starting = this.#startupAttempt;
    starting?.close();
    return {
      settle: () =>
        starting === undefined
          ? Promise.resolve()
          : starting.promise.then(
              () => undefined,
              () => undefined,
            ),
      release: () => {
        if (starting !== undefined && this.#startupAttempt === starting)
          this.#startupAttempt = undefined;
      },
    };
  }

  #waitForClose(
    closing: Promise<CloseOutcome>,
    signal: AbortSignal | undefined,
  ): Promise<Result<Started, Failure>> {
    const onFulfilled = (
      closed: CloseOutcome | AbortedWait,
    ): Promise<Result<Started, Failure>> | Result<Started, Failure> => {
      if (closed instanceof AbortedWait)
        return err(this.#callbacks.cancelWait(signal, closed));
      const action = this.#callbacks.afterClose(closed);
      return action.kind === "retry" ? this.start(signal) : action.result;
    };
    const onCloseRejected = this.#callbacks.onCloseRejected;
    return onCloseRejected === undefined
      ? waitForAbortable(closing, signal).then(onFulfilled)
      : waitForAbortable(closing, signal).then(onFulfilled, (cause: unknown) =>
          err(onCloseRejected(cause)),
        );
  }

  #observeAttempt(
    attempt: SharedStartupAttempt<Result<Started, Failure>>,
  ): void {
    // Attached before any waiter joins, so it runs first: a retry waiter that
    // wakes on this settlement must already find the slot cleared.
    void attempt.promise.then(
      (result) => {
        if (result.ok) return;
        const isCurrent = this.#startupAttempt === attempt;
        const blocked = this.#callbacks.blocksRestart(result.error);
        const cleared =
          isCurrent && (!blocked || !this.#callbacks.retainBlockedAttempt);
        if (cleared) this.#startupAttempt = undefined;
        this.#callbacks.onStartupFailure?.(result.error, {
          isCurrent,
          cleared,
        });
      },
      (cause: unknown) => {
        this.#callbacks.onStartupRejection?.(cause);
        if (this.#startupAttempt === attempt) this.#startupAttempt = undefined;
      },
    );
  }

  async #waitForStartup(
    attempt: SharedStartupAttempt<Result<Started, Failure>>,
    signal: AbortSignal | undefined,
  ): Promise<Result<Started, Failure>> {
    const waited = await attempt.wait(signal);
    if (waited.status === "completed") return waited.value;
    if (waited.status === "stopped" && !waited.value.ok) return waited.value;
    return err(this.#callbacks.cancelWait(signal));
  }

  /** Cleanup belongs to the abandoned attempt, never to a prospective retry. */
  async #retryAfterAbortedStartup(
    attempt: SharedStartupAttempt<Result<Started, Failure>>,
    signal: AbortSignal | undefined,
  ): Promise<Result<Started, Failure>> {
    const waited = await waitForRetainedResult(attempt.promise, signal);
    if (waited instanceof AbortedWait)
      return err(this.#callbacks.cancelWait(signal, waited));
    if (waited.ok || this.#callbacks.blocksRestart(waited.error)) return waited;
    return this.start(signal);
  }
}
