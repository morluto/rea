import { isAborted } from "../domain/analysisErrorCore.js";
import { addAbortListener } from "node:events";
import { Readable } from "node:stream";

import {
  ArtifactReaderFailure,
  artifactReadCancelledBy,
  type ArtifactResourceScope,
} from "../resources/index.js";

const MAX_MEMBER_STREAMS = 4;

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
        if (isAborted(signal)) throw cancelled();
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
  if (isAborted(signal)) onAbort();
  else if (signal !== undefined) {
    const listener = addAbortListener(signal, onAbort);
    output.once("close", () => listener[Symbol.dispose]());
  }
  return output;
};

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
    const abortChunks = (): void => controller.abort(signal?.reason);
    let listener: Disposable | undefined;
    if (isAborted(signal)) abortChunks();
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
