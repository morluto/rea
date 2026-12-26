import { isAborted } from "../domain/analysisErrorCore.js";
import { err, type Result } from "../domain/result.js";
import {
  AbortedWait,
  waitForAbortable,
  waitForRetainedResult,
} from "../process/AbortablePromise.js";
import { SharedStartupAttempt } from "../process/SharedStartupAttempt.js";

export type AfterCloseStartAction<Started, Failure> =
  | { readonly kind: "retry" }
  | { readonly kind: "return"; readonly result: Result<Started, Failure> };

export interface StartupFailureObservation {
  readonly isCurrent: boolean;
  readonly cleared: boolean;
}

interface GracefulClose {
  readonly escalate: () => void;
  readonly releaseStartup: () => boolean;
}

export interface BridgeStartupCallbacks<Started, Failure, CloseOutcome> {
  readonly runStartup: (
    signal: AbortSignal,
  ) => Promise<Result<Started, Failure>>;
  readonly beforeNewStartup?: () => Failure | undefined;
  readonly cancelWait: (
    signal: AbortSignal | undefined,
    aborted?: AbortedWait,
  ) => Failure;
  readonly blocksRestart: (failure: Failure) => boolean;
  readonly retainBlockedAttempt: boolean;
  readonly onStartupFailure?: (
    failure: Failure,
    observation: StartupFailureObservation,
  ) => void;
  readonly onStartupRejection?: (cause: unknown) => void;
  readonly afterClose: (
    outcome: CloseOutcome,
  ) => AfterCloseStartAction<Started, Failure>;
  readonly onCloseRejected?: (cause: unknown) => Failure;
}

export class BridgeStartupCoordinator<Started, Failure, CloseOutcome> {
  readonly #callbacks: BridgeStartupCallbacks<Started, Failure, CloseOutcome>;
  #startupAttempt: SharedStartupAttempt<Result<Started, Failure>> | undefined;
  #closing:
    | {
        readonly promise: Promise<CloseOutcome>;
        readonly graceful: GracefulClose | undefined;
      }
    | undefined;

  constructor(
    callbacks: BridgeStartupCallbacks<Started, Failure, CloseOutcome>,
  ) {
    this.#callbacks = callbacks;
  }

  get startupSucceeded(): boolean {
    const startup = this.#startupAttempt?.settlement;
    return startup?.status === "completed" && startup.value.ok;
  }

  get hasStartupAttempt(): boolean {
    return this.#startupAttempt !== undefined;
  }

  get startupPending(): boolean {
    return this.#startupAttempt !== undefined && !this.#startupAttempt.settled;
  }

  start(signal?: AbortSignal): Promise<Result<Started, Failure>> {
    if (isAborted(signal))
      return Promise.resolve(err(this.#callbacks.cancelWait(signal)));
    const closing = this.activeClose;
    if (closing !== undefined) return this.#waitForClose(closing, signal);
    const current = this.#startupAttempt;
    if (current !== undefined)
      return isAborted(current.signal)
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

  get activeClose(): Promise<CloseOutcome> | undefined {
    return this.#closing?.promise;
  }

  close(
    run: () => Promise<CloseOutcome>,
    mode?: GracefulClose | "force",
  ): Promise<CloseOutcome> {
    const previous = this.#closing;
    if (previous !== undefined && (mode !== "force" || !previous.graceful))
      return previous.promise;

    const starting = this.#startupAttempt;
    const graceful = mode === "force" ? undefined : mode;
    const finish = async (): Promise<CloseOutcome> => {
      try {
        await starting?.promise.catch(() => undefined);
        return await run();
      } finally {
        if (this.#closing?.promise === promise) this.#closing = undefined;
        if (
          this.#startupAttempt === starting &&
          (graceful?.releaseStartup() ?? true)
        )
          this.#startupAttempt = undefined;
      }
    };
    const promise =
      previous === undefined
        ? Promise.resolve().then(finish)
        : previous.promise.then(finish, finish);
    this.#closing = { promise, graceful };
    starting?.close();
    previous?.graceful?.escalate();
    return promise;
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
