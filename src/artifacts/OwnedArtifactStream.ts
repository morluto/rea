import { isAborted } from "../domain/analysisErrorCore.js";
import { addAbortListener } from "node:events";
import { pipeline, Readable, Transform } from "node:stream";

import {
  ArtifactReaderFailure,
  artifactReadCancelledBy,
  type ArtifactEntry,
  type ArtifactResourceScope,
} from "../resources/index.js";

const READER_CLOSED = Symbol("Artifact stream reader closed");

export interface ArtifactMemberLifecycle {
  readonly signal: AbortSignal;
  readonly cancellationFailure: (reason: unknown) => ArtifactReaderFailure;
  verify(check: (signal: AbortSignal) => Promise<unknown>): Promise<void>;
}

export class ArtifactStreamLifecycle {
  readonly #shutdown = new AbortController();

  constructor(private readonly label: string) {}

  get closed(): boolean {
    return isAborted(this.#shutdown.signal);
  }

  close(): void {
    this.#shutdown.abort(READER_CLOSED);
  }

  member(caller: AbortSignal | undefined): ArtifactMemberLifecycle {
    const signal =
      caller === undefined
        ? this.#shutdown.signal
        : AbortSignal.any([caller, this.#shutdown.signal]);
    const cancellationFailure = (reason: unknown): ArtifactReaderFailure =>
      reason === READER_CLOSED
        ? new ArtifactReaderFailure(
            "unavailable",
            `${this.label} reader closed`,
          )
        : new ArtifactReaderFailure(
            "cancelled",
            `${this.label} read cancelled`,
            { cause: reason },
          );
    return {
      signal,
      cancellationFailure,
      async verify(check) {
        try {
          await check(signal);
        } catch (cause) {
          if (
            signal.reason === READER_CLOSED &&
            artifactReadCancelledBy(cause, signal)
          )
            throw cancellationFailure(READER_CLOSED);
          throw cause;
        }
        if (isAborted(signal)) throw cancellationFailure(signal.reason);
      },
    };
  }
}

export type DecodedMemberReadState = "idle" | "pending" | "failed";

export const decodedArtifactMemberSource = (
  { signal, cancellationFailure }: ArtifactMemberLifecycle,
  produce: (
    onStateChange: (state: DecodedMemberReadState) => void,
  ) => AsyncIterable<Buffer>,
): Readable => {
  let readState: DecodedMemberReadState = "idle";
  const source = Readable.from(
    produce((state) => {
      readState = state;
    }),
    { objectMode: false },
  );
  const onAbort = (): void => {
    if (readState === "idle" && !source.destroyed)
      source.destroy(cancellationFailure(signal.reason));
  };
  const listener = addAbortListener(signal, onAbort);
  source.once("close", () => listener[Symbol.dispose]());
  if (isAborted(signal)) onAbort();
  return source;
};

export const checkedArtifactMemberStream = (
  entry: ArtifactEntry,
  label: string,
  incomplete: (detail: string) => Error,
  verify: () => Promise<void>,
): Transform => {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      callback(null, chunk);
    },
    flush(callback) {
      if (bytes !== entry.declaredSize) {
        callback(incomplete(`member ended early: ${entry.path}`));
        return;
      }
      void verify().then(
        () => callback(),
        (cause: unknown) =>
          callback(
            cause instanceof Error
              ? cause
              : new Error(`${label} read failed`, { cause }),
          ),
      );
    },
  });
};

export const ownArtifactStream = (
  source: Readable | undefined,
  output: Transform,
  {
    scope,
    streams,
    signal,
    cancellationFailure,
    label,
    decode,
  }: {
    readonly scope: ArtifactResourceScope;
    readonly streams?: Set<Readable>;
    readonly decode?: Transform;
    readonly signal: AbortSignal | undefined;
    readonly cancellationFailure: (reason: unknown) => Error;
    readonly label: string;
  },
): void => {
  output.on("error", () => undefined);
  streams?.add(output);
  if (decode !== undefined) {
    decode.on("error", () => undefined);
    streams?.add(decode);
  }
  let producerComplete = false;
  let sourceRetired = false;
  const upstream = decode ?? source;
  const cancelRetiredSourceDecode = (): boolean => {
    if (
      decode === undefined ||
      !sourceRetired ||
      !isAborted(signal) ||
      decode.destroyed ||
      decode.readableEnded
    )
      return false;
    decode.destroy(cancellationFailure(signal.reason));
    return true;
  };
  const canRetireOnAbort = (): boolean =>
    producerComplete ||
    (upstream?.readableEnded === true &&
      !upstream.errored &&
      output.writableLength > 0);
  const onAbort = (): void => {
    if (cancelRetiredSourceDecode()) return;
    if (!canRetireOnAbort() || output.destroyed) return;
    output.destroy(cancellationFailure(signal?.reason));
  };
  const onUpstreamEnd = (): void => {
    if (isAborted(signal)) onAbort();
  };
  const retired = new Promise<void>((resolve) => {
    output.once("close", () => {
      streams?.delete(output);
      if (decode !== undefined) streams?.delete(decode);
      listener?.[Symbol.dispose]();
      upstream?.removeListener("end", onUpstreamEnd);
      resolve();
    });
  });
  if (decode !== undefined)
    source?.once("close", () => {
      sourceRetired = true;
      cancelRetiredSourceDecode();
    });
  const listener =
    signal === undefined ? undefined : addAbortListener(signal, onAbort);
  upstream?.once("end", onUpstreamEnd);
  if (isAborted(signal)) onAbort();
  output.once("finish", () => {
    producerComplete = true;
    if (isAborted(signal)) onAbort();
  });
  void scope
    .run(async () => {
      await Promise.all([
        new Promise<void>((resolve) => {
          const done = (): void => {
            producerComplete = true;
            if (isAborted(signal)) onAbort();
            resolve();
          };
          if (source === undefined)
            process.nextTick(() => {
              if (output.destroyed) resolve();
              else output.end(() => resolve());
            });
          else if (decode === undefined) pipeline(source, output, done);
          else pipeline(source, decode, output, done);
        }),
        retired,
      ]);
    })
    .catch((cause: unknown) =>
      output.destroy(
        cause instanceof Error
          ? cause
          : new Error(`${label} stream ownership failed`, { cause }),
      ),
    );
};
