import { artifactReadCancelledBy } from "../resources/index.js";

/** Share one preparation while allowing another caller to retry its cancellation. */
export class ArtifactPreparation {
  #pending:
    | {
        readonly signal: AbortSignal | undefined;
        readonly promise: Promise<void>;
      }
    | undefined;

  constructor(
    private readonly prepare: (
      signal: AbortSignal | undefined,
    ) => Promise<void>,
    private readonly assertOpen: (signal: AbortSignal | undefined) => void,
  ) {}

  async run(signal: AbortSignal | undefined): Promise<void> {
    for (;;) {
      const pending = (this.#pending ??= {
        signal,
        promise: this.prepare(signal),
      });
      try {
        await pending.promise;
        return;
      } catch (cause: unknown) {
        if (this.#pending === pending) this.#pending = undefined;
        if (
          pending.signal !== signal &&
          signal?.aborted !== true &&
          artifactReadCancelledBy(cause, pending.signal)
        ) {
          this.assertOpen(signal);
          continue;
        }
        throw cause;
      }
    }
  }

  clear(): void {
    this.#pending = undefined;
  }
}
