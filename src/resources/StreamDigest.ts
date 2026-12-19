import { isAborted } from "../domain/analysisErrorCore.js";
import { createHash, type Hash } from "node:crypto";
import type { Readable } from "node:stream";

import { ArtifactReaderFailure } from "./ArtifactReader.js";
import { streamChunkToBuffer } from "./StreamBytes.js";

const EMPTY_SHA256 = createHash("sha256").digest("hex");

export interface StreamDigest {
  readonly sha256: string;
  readonly bytes: number;
  readonly md5?: string;
}

export type StreamDigestObserver = (chunk: Buffer) => void;

export const abortIfNeeded = (signal?: AbortSignal): void => {
  if (isAborted(signal))
    throw new ArtifactReaderFailure(
      "cancelled",
      "Artifact inventory cancelled",
      { cause: signal.reason },
    );
};

export const digestReadableToCompletion = async (
  stream: Readable,
  signal?: AbortSignal,
  integrityAlgorithm?: "sha256" | "md5",
  observe?: StreamDigestObserver,
): Promise<StreamDigest> => {
  let hash: Hash | undefined;
  const md5 = integrityAlgorithm === "md5" ? createHash("md5") : undefined;
  let bytes = 0;
  for await (const raw of stream) {
    abortIfNeeded(signal);
    const chunk = streamChunkToBuffer(raw);
    bytes += chunk.length;
    if (chunk.length > 0) {
      (hash ??= createHash("sha256")).update(chunk);
      md5?.update(chunk);
    }
    observe?.(chunk);
  }
  return {
    sha256: hash?.digest("hex") ?? EMPTY_SHA256,
    ...(md5 === undefined ? {} : { md5: md5.digest("hex") }),
    bytes,
  };
};
