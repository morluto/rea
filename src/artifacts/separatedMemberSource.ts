import type { Readable } from "node:stream";

import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { isAborted } from "../domain/analysisErrorCore.js";
import { artifactReadCancelledBy } from "../resources/index.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import {
  decodedArtifactMemberSource,
  type ArtifactMemberLifecycle,
  type DecodedMemberReadState,
} from "./OwnedArtifactStream.js";

export interface MemberRange {
  readonly offset: number;
  readonly length: number;
}

const readRanges = async function* (
  format: string,
  ranges: readonly MemberRange[],
  { handle, initial }: StableRegularFileDescriptor,
  { signal, cancellationFailure }: ArtifactMemberLifecycle,
  onStateChange: (state: DecodedMemberReadState) => void,
): AsyncIterable<Buffer> {
  for (const range of ranges) {
    const end = range.offset + range.length;
    for (let offset = range.offset; offset < end;) {
      const length = Math.min(64 * 1024, end - offset);
      onStateChange("pending");
      let chunk: Buffer;
      try {
        if (isAborted(signal)) throw cancellationFailure(signal.reason);
        chunk = await readArtifactFileBytes(
          format,
          handle,
          offset,
          length,
          initial.size,
          signal,
        );
        onStateChange("idle");
      } catch (cause: unknown) {
        onStateChange("failed");
        if (artifactReadCancelledBy(cause, signal))
          throw cancellationFailure(signal.reason);
        throw cause;
      }
      if (isAborted(signal)) throw cancellationFailure(signal.reason);
      offset += chunk.length;
      yield chunk;
    }
  }
};

export const separatedMemberSource = (
  format: string,
  ranges: readonly MemberRange[],
  carrier: StableRegularFileDescriptor,
  member: ArtifactMemberLifecycle,
): Readable =>
  decodedArtifactMemberSource(member, (onStateChange) =>
    readRanges(format, ranges, carrier, member, onStateChange),
  );
