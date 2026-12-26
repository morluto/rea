import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import {
  ArtifactReaderFailure,
  normalizeArtifactPath,
} from "../resources/index.js";
import type {
  ArtifactReader,
  ArtifactReaderTraversal,
  ArtifactTraversalOmission,
  ArtifactTraversalSink,
} from "../resources/index.js";

export const readerCoverageFromLimitations = (
  limitations: readonly string[],
): ArtifactReaderTraversal =>
  limitations.length === 0
    ? { status: "complete", limitations: [] }
    : { status: "unknown", limitations };

export class ArtifactTraversalTerminalFailure extends ArtifactReaderFailure {
  constructor(cause: ArtifactReaderFailure) {
    super(
      cause.reason,
      cause.message,
      { ...cause.primaryFacts(), cause },
      cause.details,
    );
  }
}

interface TraversableArtifactReader<Entry, Options> {
  readonly format: ArtifactReader["format"];
  entries(
    signal: AbortSignal | undefined,
    options: Options,
  ): AsyncIterable<Entry>;
}

export const declaredArtifactEntries = <
  Entry,
  Options extends ArtifactTraversalSink,
>(
  reader: TraversableArtifactReader<Entry, NoInfer<Options>>,
  signal: AbortSignal | undefined,
  options: Options,
): AsyncIterableIterator<Entry, undefined> => {
  let declared = false;
  let end: "exhausted" | "failed" | "stopped" | undefined;
  const iterator = reader
    .entries(signal, {
      ...options,
      onCoverage: (coverage: ArtifactReaderTraversal) => {
        declared = true;
        options.onCoverage(coverage);
      },
    })
    [Symbol.asyncIterator]();
  const unknown = (limitation: string) =>
    options.onCoverage({ status: "unknown", limitations: [limitation] });
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      let next: IteratorResult<Entry>;
      try {
        next = await iterator.next();
      } catch (cause: unknown) {
        end ??= "failed";
        throw cause;
      }
      if (next.done !== true) return next;
      if (end === undefined) {
        end = "exhausted";
        if (!declared)
          unknown(
            `The ${reader.format} reader ended its traversal without declaring coverage; members it did not list are unknown.`,
          );
      }
      return { done: true, value: undefined };
    },
    async return() {
      if (end === undefined) {
        end = "stopped";
        unknown(
          `The ${reader.format} traversal stopped before the reader finished; members after the last listed entry are unknown.`,
        );
      }
      await iterator.return?.();
      return { done: true, value: undefined };
    },
  };
};

export class ArtifactTraversalObservation {
  readonly #limitations = new Set<string>();
  #unknown = false;

  readonly record = (coverage: ArtifactReaderTraversal): void => {
    this.#unknown ||= coverage.status === "unknown";
    for (const limitation of coverage.limitations)
      this.#limitations.add(limitation);
  };

  readonly omit = (omission: ArtifactTraversalOmission): void => {
    const path = normalizeArtifactPath(omission.path);
    this.#unknown = true;
    this.#limitations.add(
      `Artifact traversal omitted ${omission.kind} at ${JSON.stringify(path)}.`,
    );
  };

  entries<Entry>(
    reader: TraversableArtifactReader<Entry, ArtifactTraversalSink>,
    signal: AbortSignal | undefined,
  ): AsyncIterableIterator<Entry, undefined> {
    return declaredArtifactEntries(reader, signal, {
      onCoverage: this.record,
      onOmission: this.omit,
    });
  }

  snapshot(): ArtifactReaderTraversal {
    return {
      status: this.#unknown ? "unknown" : "complete",
      limitations: [...this.#limitations].sort(compareUnicodeCodePoints),
    };
  }
}
