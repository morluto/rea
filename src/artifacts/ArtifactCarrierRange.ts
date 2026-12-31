import { setImmediate } from "node:timers/promises";
import type { ByteSource } from "../domain/byteSource.js";
import { createHash } from "node:crypto";
import { readExactArtifactSource } from "./ArtifactFileRange.js";
import { abortIfNeeded } from "../resources/index.js";
import { isSafeByteRange } from "../kernel/isSafeByteRange.js";

export interface ArtifactRangeCarrier {
  readonly source: ByteSource;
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
    offset > carrier.source.size ||
    length > carrier.source.size - offset
  )
    return undefined;
  return readExactArtifactSource(
    "Artifact carrier",
    carrier.source,
    offset,
    length,
    carrier.source.size,
    carrier.signal,
  );
};

export const hashArtifactRange = async (
  carrier: ArtifactRangeCarrier,
  offset: number,
  length: number,
): Promise<string | undefined> => {
  const hash = createHash("sha256");
  let remaining = length;
  let position = offset;
  let chunks = 0;
  while (remaining > 0) {
    if (chunks > 0 && chunks % 64 === 0) await setImmediate();
    chunks += 1;
    const chunkLength = Math.min(64 * 1024, remaining);
    const chunk = await readArtifactRange(carrier, position, chunkLength);
    if (chunk === undefined) return undefined;
    hash.update(chunk);
    position += chunkLength;
    remaining -= chunkLength;
  }
  return hash.digest("hex");
};
