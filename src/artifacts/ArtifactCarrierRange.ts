import type { FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import { abortIfNeeded, ArtifactReaderFailure } from "../resources/index.js";
import { isSafeByteRange } from "../kernel/isSafeByteRange.js";

interface ArtifactRangeCarrier {
  readonly handle: FileHandle;
  readonly fileSize: number;
  readonly signal: AbortSignal | undefined;
}

export interface ArtifactCarrierRange {
  readonly offset: number;
  readonly length: number;
}

export const uniqueArtifactRanges = <Range extends ArtifactCarrierRange>(
  ranges: readonly Range[],
): Range[] => {
  const unique: Range[] = [];
  const seen = new Set<string>();
  for (const range of ranges) {
    const key = `${String(range.offset)}:${String(range.length)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(range);
  }
  return unique;
};

export const readArtifactRange = async (
  carrier: ArtifactRangeCarrier,
  offset: number,
  length: number,
): Promise<Buffer | undefined> => {
  abortIfNeeded(carrier.signal);
  if (
    !isSafeByteRange(offset, length) ||
    offset > carrier.fileSize ||
    length > carrier.fileSize - offset
  )
    return undefined;
  const bytes = await readFileHandleRange(carrier.handle, offset, length, () =>
    abortIfNeeded(carrier.signal),
  );
  abortIfNeeded(carrier.signal);
  if (bytes.length !== length)
    throw new ArtifactReaderFailure(
      "integrity",
      "Artifact carrier ended before its measured extent",
      { integrityCheck: "read-coverage" },
    );
  return bytes;
};

export const hashArtifactRange = async (
  carrier: ArtifactRangeCarrier,
  offset: number,
  length: number,
): Promise<string | undefined> => {
  const hash = createHash("sha256");
  let remaining = length;
  let position = offset;
  while (remaining > 0) {
    const chunkLength = Math.min(64 * 1024, remaining);
    const chunk = await readArtifactRange(carrier, position, chunkLength);
    if (chunk === undefined) return undefined;
    hash.update(chunk);
    position += chunkLength;
    remaining -= chunkLength;
  }
  return hash.digest("hex");
};
