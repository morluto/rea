import type { Readable } from "node:stream";

import { isAborted } from "../domain/analysisErrorCore.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactReadCancelledBy } from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  decodedArtifactMemberSource,
  type ArtifactMemberLifecycle,
  type DecodedMemberReadState,
} from "./OwnedArtifactStream.js";

const CHUNK_BYTES = 64 * 1024;

export interface ArtifactSegment {
  readonly offset: number | null;
  readonly length: number;
}

export const artifactSegmentSource = (
  format: string,
  segments: AsyncIterable<ArtifactSegment> | Iterable<ArtifactSegment>,
  { handle, initial }: StableRegularFileDescriptor,
  member: ArtifactMemberLifecycle,
): Readable =>
  artifactChunkSource(
    artifactSegmentChunks(
      segments,
      createExactArtifactRead(format, handle, initial.size, member.signal),
    ),
    member,
  );

export const artifactChunkSource = (
  chunks: AsyncIterable<Buffer>,
  member: ArtifactMemberLifecycle,
): Readable =>
  decodedArtifactMemberSource(member, (onStateChange) =>
    settledChunks(chunks, member, onStateChange),
  );

export async function* artifactSegmentChunks(
  segments: AsyncIterable<ArtifactSegment> | Iterable<ArtifactSegment>,
  read: (offset: number, length: number) => Promise<Buffer>,
): AsyncGenerator<Buffer> {
  for await (const { offset, length } of segments)
    for (let position = 0; position < length; position += CHUNK_BYTES) {
      const bytes = Math.min(CHUNK_BYTES, length - position);
      yield offset === null
        ? Buffer.alloc(bytes)
        : await read(offset + position, bytes);
    }
}

async function* settledChunks(
  chunks: AsyncIterable<Buffer>,
  { signal, cancellationFailure }: ArtifactMemberLifecycle,
  onStateChange: (state: DecodedMemberReadState) => void,
): AsyncIterable<Buffer> {
  const produced = chunks[Symbol.asyncIterator]();
  for (;;) {
    onStateChange("pending");
    let next: IteratorResult<Buffer>;
    try {
      if (isAborted(signal)) throw cancellationFailure(signal.reason);
      next = await produced.next();
      onStateChange("idle");
    } catch (cause: unknown) {
      onStateChange("failed");
      if (artifactReadCancelledBy(cause, signal))
        throw cancellationFailure(signal.reason);
      throw cause;
    }
    if (isAborted(signal)) throw cancellationFailure(signal.reason);
    if (next.done === true) return;
    yield next.value;
  }
}
