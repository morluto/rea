import type { AsarHeaderAdmission } from "../config/asarHeaderAdmission.js";
import type { FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import type { Readable } from "node:stream";

import {
  abortIfNeeded,
  digestReadableToCompletion,
  hashStableRootArtifactHandle,
  type StreamDigest,
} from "../resources/index.js";
import {
  createArtifactClassificationProbe,
  type ArtifactClassificationEvidence,
} from "./ArtifactClassificationProbe.js";

export type HashResult = ArtifactClassificationEvidence & StreamDigest;

export const hashReadable = async (
  stream: Readable,
  signal?: AbortSignal,
  integrityAlgorithm?: "sha256" | "md5",
  asarHeaderAdmission?: AsarHeaderAdmission,
  observeChunk?: (chunk: Buffer) => void,
): Promise<HashResult> => {
  const completed = await hashReadableToCompletion(
    stream,
    signal,
    integrityAlgorithm,
    asarHeaderAdmission,
    observeChunk,
  );
  abortIfNeeded(signal);
  return completed;
};

export const hashReadableToCompletion = async (
  stream: Readable,
  signal?: AbortSignal,
  integrityAlgorithm?: "sha256" | "md5",
  asarHeaderAdmission?: AsarHeaderAdmission,
  observeChunk?: (chunk: Buffer) => void,
): Promise<HashResult> => {
  const probe = createArtifactClassificationProbe(asarHeaderAdmission);
  const digest = await digestReadableToCompletion(
    stream,
    signal,
    integrityAlgorithm,
    (chunk) => {
      observeChunk?.(chunk);
      probe.write(chunk);
    },
  );
  return { ...digest, ...probe.finish(digest.bytes) };
};

export const classifyStableRootArtifactHandle = async (
  path: string,
  handle: FileHandle,
  initial: Stats,
  signal?: AbortSignal,
): Promise<HashResult> => {
  const probe = createArtifactClassificationProbe(undefined);
  const digest = await hashStableRootArtifactHandle(
    path,
    handle,
    initial,
    signal,
    (chunk) => probe.write(chunk),
  );
  return { ...digest, ...probe.finish(digest.bytes) };
};
