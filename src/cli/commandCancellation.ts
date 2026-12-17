import {
  AnalysisCancelledError,
  CallerAbort,
} from "../domain/analysisErrorCore.js";

type CommandCancellationExitStatus = 130 | 143;

export interface CommandCancellationHost {
  on(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  exitCode?: number | string | null | undefined;
}

const committedCommands = new WeakSet<AbortSignal>();

/** A verified success receipt is not a cancelled invocation. */
export const markCommandPublicationCommitted = (signal: AbortSignal): void => {
  committedCommands.add(signal);
};

/** Own process signals until both the operation and its resources settle. */
export class CommandCancellationScope {
  readonly #controller = new AbortController();
  #exitStatus: CommandCancellationExitStatus | undefined;
  #finished = false;
  #closed = false;

  constructor(private readonly host: CommandCancellationHost = process) {
    host.on("SIGINT", this.#interrupt);
    host.on("SIGTERM", this.#terminate);
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get exitStatus(): CommandCancellationExitStatus | undefined {
    return committedCommands.has(this.signal) ? undefined : this.#exitStatus;
  }

  readonly #interrupt = () => this.#abort("SIGINT", 130);
  readonly #terminate = () => this.#abort("SIGTERM", 143);

  #abort(
    signal: "SIGINT" | "SIGTERM",
    status: CommandCancellationExitStatus,
  ): void {
    this.#exitStatus ??= status;
    this.#controller.abort(CallerAbort.forProcessSignal(signal));
    if (this.#finished) this.finish();
  }

  finish(): void {
    this.#finished = true;
    const status = this.exitStatus;
    if (status !== undefined) this.host.exitCode = status;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.host.off("SIGINT", this.#interrupt);
    this.host.off("SIGTERM", this.#terminate);
    this.finish();
  }
}

const cancellationStatuses = new WeakMap<
  object,
  CommandCancellationExitStatus
>();

export const commandCancellationStatus = (
  outcome: unknown,
): CommandCancellationExitStatus | undefined =>
  typeof outcome === "object" && outcome !== null
    ? cancellationStatuses.get(outcome)
    : undefined;

export const withCommandCancellation = async <Value>(
  operation: (signal: AbortSignal) => Promise<Value>,
  host: CommandCancellationHost = process,
): Promise<Value> => {
  const scope = new CommandCancellationScope(host);
  try {
    const value = await operation(scope.signal);
    if (
      scope.exitStatus !== undefined &&
      typeof value === "object" &&
      value !== null
    )
      cancellationStatuses.set(value, scope.exitStatus);
    return value;
  } catch (cause: unknown) {
    if (
      scope.exitStatus !== undefined &&
      cause instanceof Error &&
      (cause === scope.signal.reason ||
        (cause instanceof AnalysisCancelledError &&
          cause.cause === scope.signal.reason))
    )
      cancellationStatuses.set(cause, scope.exitStatus);
    throw cause;
  } finally {
    scope.close();
  }
};
