import { CallerAbort } from "../domain/analysisErrorCore.js";

export interface CommandCancellationHost {
  on(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  exitCode?: number | string | null | undefined;
}

export class CommandCancellationScope {
  readonly #controller = new AbortController();
  #exitStatus: 130 | 143 | undefined;
  #finished = false;
  #closed = false;

  constructor(private readonly host: CommandCancellationHost = process) {
    host.on("SIGINT", this.#interrupt);
    host.on("SIGTERM", this.#terminate);
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get exitStatus(): 130 | 143 | undefined {
    return this.#exitStatus;
  }

  readonly #interrupt = () => this.#abort("SIGINT", 130);
  readonly #terminate = () => this.#abort("SIGTERM", 143);

  #abort(signal: "SIGINT" | "SIGTERM", status: 130 | 143): void {
    this.#exitStatus ??= status;
    this.#controller.abort(CallerAbort.forProcessSignal(signal));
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
    this.finish();
  }
}

export const withCommandCancellation = async <Value>(
  operation: (signal: AbortSignal) => Promise<Value>,
  host: CommandCancellationHost = process,
): Promise<Value> => {
  const scope = new CommandCancellationScope(host);
  try {
    return await operation(scope.signal);
  } finally {
    scope.close();
  }
};
