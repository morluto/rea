import type { Readable } from "node:stream";

import { isAborted } from "../domain/analysisErrorCore.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactReadCancelledBy } from "../resources/index.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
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
  segments: AsyncIterable<ArtifactSegment>,
  carrier: StableRegularFileDescriptor,
  member: ArtifactMemberLifecycle,
): Readable =>
  decodedArtifactMemberSource(member, (onStateChange) =>
    readSegments(format, segments, carrier, member, onStateChange),
  );

async function* readSegments(
  format: string,
  segments: AsyncIterable<ArtifactSegment>,
  { handle, initial }: StableRegularFileDescriptor,
  { signal, cancellationFailure }: ArtifactMemberLifecycle,
  onStateChange: (state: DecodedMemberReadState) => void,
): AsyncIterable<Buffer> {
  const settle = async <Value>(read: () => Promise<Value>): Promise<Value> => {
    onStateChange("pending");
    let value: Value;
    try {
      if (isAborted(signal)) throw cancellationFailure(signal.reason);
      value = await read();
      onStateChange("idle");
    } catch (cause: unknown) {
      onStateChange("failed");
      if (artifactReadCancelledBy(cause, signal))
        throw cancellationFailure(signal.reason);
      throw cause;
    }
    if (isAborted(signal)) throw cancellationFailure(signal.reason);
    return value;
  };
  const located = segments[Symbol.asyncIterator]();
  for (;;) {
    const next = await settle(() => located.next());
    if (next.done === true) return;
    const { offset, length } = next.value;
    for (let position = 0; position < length;) {
      const chunk = await settle(async () => {
        const bytes = Math.min(CHUNK_BYTES, length - position);
        return offset === null
          ? Buffer.alloc(bytes)
          : readArtifactFileBytes(
              format,
              handle,
              offset + position,
              bytes,
              initial.size,
              signal,
            );
      });
      position += chunk.length;
      yield chunk;
    }
  }
}
