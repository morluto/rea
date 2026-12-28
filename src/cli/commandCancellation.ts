import {
  AnalysisCancelledError,
  CallerAbort,
} from "../domain/analysisErrorCore.js";
import { HOST_PLATFORM, type HostPlatform } from "../platform/HostPlatform.js";

type CommandCancellationExitStatus = 130 | 143 | 149;
type CommandCancellationSignal = "SIGINT" | "SIGTERM" | "SIGBREAK";

export interface CommandCancellationHost {
  on(signal: CommandCancellationSignal, listener: () => void): unknown;
  off(signal: CommandCancellationSignal, listener: () => void): unknown;
  exitCode?: number | string | null | undefined;
}

export class CommandCancellationScope {
  readonly #controller = new AbortController();
  #exitStatus: CommandCancellationExitStatus | undefined;
  #finished = false;
  #closed = false;

  constructor(
    private readonly host: CommandCancellationHost = process,
    private readonly platform: HostPlatform = HOST_PLATFORM,
  ) {
    host.on("SIGINT", this.#interrupt);
    host.on("SIGTERM", this.#terminate);
    if (this.platform.platform === "win32") host.on("SIGBREAK", this.#break);
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get exitStatus(): CommandCancellationExitStatus | undefined {
    return this.#exitStatus;
  }

  readonly #interrupt = () => this.#abort("SIGINT", 130);
  readonly #terminate = () => this.#abort("SIGTERM", 143);
  readonly #break = () => this.#abort("SIGBREAK", 149);

  #abort(
    signal: CommandCancellationSignal,
    status: CommandCancellationExitStatus,
  ): void {
    this.#exitStatus ??= status;
    this.#controller.abort(
      CallerAbort.forProcessSignal(signal === "SIGBREAK" ? "SIGTERM" : signal),
    );
    if (this.#finished) this.finish();
  }

  finish(): void {
    this.#finished = true;
    if (this.#exitStatus !== undefined) this.host.exitCode = this.#exitStatus;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.host.off("SIGINT", this.#interrupt);
    this.host.off("SIGTERM", this.#terminate);
    if (this.platform.platform === "win32")
      this.host.off("SIGBREAK", this.#break);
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
  platform: HostPlatform = HOST_PLATFORM,
): Promise<Value> => {
  const scope = new CommandCancellationScope(host, platform);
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
