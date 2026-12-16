import { addAbortListener } from "node:events";
import { Readable } from "node:stream";

import {
  ArtifactReaderFailure,
  artifactReadCancelledBy,
  type ArtifactResourceScope,
} from "../resources/index.js";

/** Bound concurrent file ranges, gzip inflaters, and UnityFS block buffers per reader. */
const MAX_MEMBER_STREAMS = 4;

/**
 * Stream an iterator's chunks and retire the stream on cancellation, including
 * while backpressure leaves the iterator unread. An outstanding iterator read
 * owns its failure; a successful read observes cancellation before yielding.
 */
export const cancellableArtifactChunks = (
  chunks: AsyncIterable<Buffer>,
  {
    signal,
    cancellationFailure,
    highWaterMark,
  }: {
    readonly signal: AbortSignal | undefined;
    readonly cancellationFailure: (reason: unknown) => Error;
    readonly highWaterMark?: number;
  },
): Readable => {
  let pending = false;
  const cancelled = (): Error => cancellationFailure(signal?.reason);
  const tracked = async function* (): AsyncGenerator<Buffer> {
    const iterator = chunks[Symbol.asyncIterator]();
    try {
      while (true) {
        pending = true;
        let next: IteratorResult<Buffer>;
        try {
          next = await iterator.next();
        } catch (cause) {
          if (artifactReadCancelledBy(cause, signal)) throw cancelled();
          throw cause;
        } finally {
          pending = false;
        }
        if (signal?.aborted) throw cancelled();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      await iterator.return?.();
    }
  };
  const output = Readable.from(tracked(), {
    objectMode: false,
    ...(highWaterMark === undefined ? {} : { highWaterMark }),
  });
  const onAbort = (): void => {
    if (!pending && !output.destroyed) output.destroy(cancelled());
  };
  if (signal?.aborted === true) onAbort();
  else if (signal !== undefined) {
    const listener = addAbortListener(signal, onAbort);
    output.once("close", () => listener[Symbol.dispose]());
  }
  return output;
};

/** Keeps a reader's member iterators owned through every pending read and stream close. */
export class OwnedAsyncArtifactStreams {
  readonly #streams = new Map<Readable, AbortController>();

  constructor(
    private readonly scope: ArtifactResourceScope,
    private readonly label: string,
    private readonly highWaterMark: number,
  ) {}

  open(
    signal: AbortSignal | undefined,
    readChunks: (signal: AbortSignal) => AsyncIterable<Buffer>,
  ): Readable {
    if (this.#streams.size >= MAX_MEMBER_STREAMS)
      throw new ArtifactReaderFailure(
        "limit",
        `${this.label} reader already owns four active member streams`,
        { boundary: "capacity" },
      );
    const controller = new AbortController();
    const chunks = readChunks(controller.signal);
    // Abort the member's reads before the stream retires its iterator.
    const abortChunks = (): void => controller.abort(signal?.reason);
    let listener: Disposable | undefined;
    if (signal?.aborted === true) abortChunks();
    else if (signal !== undefined)
      listener = addAbortListener(signal, abortChunks);
    const output = cancellableArtifactChunks(chunks, {
      signal,
      cancellationFailure: (reason) =>
        new ArtifactReaderFailure(
          "cancelled",
          `${this.label} member read cancelled`,
          { cause: reason },
        ),
      highWaterMark: this.highWaterMark,
    });
    output.on("error", () => undefined);
    this.#streams.set(output, controller);
    const completion = new Promise<void>((resolve) => {
      output.once("close", () => {
        listener?.[Symbol.dispose]();
        this.#streams.delete(output);
        resolve();
      });
    });
    void this.scope
      .run(() => completion)
      .catch((cause: unknown) => {
        controller.abort(cause);
        output.destroy(
          cause instanceof Error
            ? cause
            : new Error(`${this.label} stream ownership failed`, { cause }),
        );
      });
    return output;
  }

  close(): void {
    for (const [stream, controller] of this.#streams) {
      const cause = new ArtifactReaderFailure(
        "unavailable",
        `${this.label} reader closed`,
      );
      controller.abort(cause);
      stream.destroy(cause);
    }
  }
}
