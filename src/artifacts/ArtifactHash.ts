import type { ArtifactIntegrityClaim } from "../domain/artifactIntegrity.js";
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

let emptyClassification: ArtifactClassificationEvidence | undefined;

const classifyEmptyStream = (): ArtifactClassificationEvidence => {
  const facts = (emptyClassification ??=
    createArtifactClassificationProbe().finish(0));
  return {
    ...facts,
    prefix: Buffer.alloc(0),
    suffix: Buffer.alloc(0),
    asarHeader: { ...facts.asarHeader },
    fatHeader: { ...facts.fatHeader },
  };
};

export const hashReadable = async (
  stream: Readable,
  signal?: AbortSignal,
  integrityAlgorithm?: ArtifactIntegrityClaim["algorithm"],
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
  integrityAlgorithm?: ArtifactIntegrityClaim["algorithm"],
  asarHeaderAdmission?: AsarHeaderAdmission,
  observeChunk?: (chunk: Buffer) => void,
): Promise<HashResult> => {
  let probe: ReturnType<typeof createArtifactClassificationProbe> | undefined;
  const digest = await digestReadableToCompletion(
    stream,
    signal,
    integrityAlgorithm,
    (chunk) => {
      observeChunk?.(chunk);
      if (chunk.length > 0)
        (probe ??= createArtifactClassificationProbe(
          asarHeaderAdmission,
          "member",
        )).write(chunk);
    },
  );
  return {
    ...digest,
    ...(probe?.finish(digest.bytes) ?? classifyEmptyStream()),
  };
};

export const classifyStableRootArtifactHandle = async (
  path: string,
  handle: FileHandle,
  initial: Stats,
  signal?: AbortSignal,
): Promise<HashResult> => {
  const probe = createArtifactClassificationProbe(undefined, "digest");
  const digest = await hashStableRootArtifactHandle(
    path,
    handle,
    initial,
    signal,
    (chunk) => probe.write(chunk),
  );
  return { ...digest, ...probe.finish(digest.bytes) };
};
