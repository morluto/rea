import { Writable, type Readable } from "node:stream";
import { finished } from "node:stream/promises";

/** Borrow a progress destination while owning backpressure and write acknowledgements. */
export class UpdateCommandProgress {
  readonly #streams: Readable[] = [];
  readonly #sink: Writable;
  readonly #finished: Promise<Error | undefined>;
  #closing: Promise<Error | undefined> | undefined;
  #failed = false;
  #pendingWrites = 0;
  #closed = false;
  readonly #onDestinationError = (cause: Error): void => {
    this.#failDestination(cause);
  };
  readonly #onDestinationClose = (): void => {
    this.#failDestination(
      new Error("progress destination closed before collection completed"),
    );
  };

  constructor(private readonly destination: Writable) {
    this.#sink = new Writable({
      write: (chunk: Buffer, encoding, callback) => {
        this.#pendingWrites++;
        let settled = false;
        const acknowledge = (cause?: Error | null): void => {
          if (settled) return;
          settled = true;
          this.#pendingWrites--;
          callback(cause);
          // A destination can emit its write error after invoking the callback.
          setImmediate(() => this.#releaseDestination());
        };
        try {
          destination.write(chunk, encoding, acknowledge);
        } catch (cause: unknown) {
          acknowledge(
            cause instanceof Error ? cause : new Error(String(cause)),
          );
        }
      },
    });
    this.#finished = finished(this.#sink, { cleanup: true }).then(
      () => undefined,
      (cause: unknown) => {
        this.#failed = true;
        for (const stream of this.#streams) {
          stream.unpipe(this.#sink);
          stream.resume();
        }
        return cause instanceof Error ? cause : new Error(String(cause));
      },
    );
    destination.on("error", this.#onDestinationError);
    destination.on("close", this.#onDestinationClose);
    if (destination.destroyed) this.#onDestinationClose();
  }

  pipe(stream: Readable): void {
    this.#streams.push(stream);
    if (this.#failed) stream.resume();
    else stream.pipe(this.#sink, { end: false });
  }

  close(): Promise<Error | undefined> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<Error | undefined> {
    for (const stream of this.#streams) stream.unpipe(this.#sink);
    this.#sink.end();
    try {
      return await this.#finished;
    } finally {
      this.#closed = true;
      setImmediate(() => this.#releaseDestination());
    }
  }
  #releaseDestination(): void {
    if (this.#closed && this.#pendingWrites === 0) {
      this.destination.off("error", this.#onDestinationError);
      this.destination.off("close", this.#onDestinationClose);
    }
  }

  #failDestination(cause: Error): void {
    // physical closure can precede a borrowed writer's acknowledgement. fail our
    // sink to release backpressure, retaining listeners until late writes settle.
    if (!this.#sink.destroyed && !this.#sink.writableFinished)
      this.#sink.destroy(cause);
  }
}
