import type { ByteSource } from "../../domain/byteSource.js";
import { readExactArtifactSource } from "../ArtifactFileRange.js";
import { BinaryReader } from "../../domain/binaryContainer.js";
import {
  DEFAULT_DOTNET_BUNDLE_READER_LIMITS,
  type DotnetBundleReaderLimits,
} from "../../domain/artifactReaderLimits.js";

import {
  ArtifactPathRegistry,
  normalizeArtifactPath,
  ArtifactReaderFailure,
  malformedArtifact,
  truncatedArtifact,
  artifactFixedLimitFailure,
  artifactReaderLimitFailure,
  abortIfNeeded,
} from "../../resources/index.js";
import { decodeStrictUtf8 } from "../../domain/strictUtf8.js";

export const DOTNET_BUNDLE_SIGNATURE = Buffer.from(
  "8b1202b96a612038727b930214d7a03213f5b9e6efae3318ee3b2dce24b36aae",
  "hex",
);

const GAP_SCAN_BYTES = 64 * 1024;

export interface DotnetBundleFile {
  readonly path: string;
  readonly offset: number;
  readonly size: number;
  readonly compressedSize: number;
  readonly storedSize: number;
  readonly fileType: number;
}

export interface DotnetBundle {
  readonly majorVersion: number;
  readonly minorVersion: number;
  readonly headerOffset: number;
  readonly manifestEnd: number;
  readonly interiorGaps: readonly DotnetBundleGap[];
  readonly files: readonly DotnetBundleFile[];
}

export interface DotnetBundleGap {
  readonly offset: number;
  readonly size: number;
}

export interface DotnetBundleNonzeroBytes {
  readonly count: number;
  readonly firstOffset: number;
}

export const findDotnetBundleHeader = async (
  source: ByteSource,
  signal?: AbortSignal,
  markerSearchEnd = source.size,
): Promise<number | undefined> => {
  abortIfNeeded(signal);
  if (markerSearchEnd === 0) return undefined;
  const SEAM_CARRY = 39;
  const seam = Buffer.allocUnsafe(SEAM_CARRY * 2);
  const seamReader = new BinaryReader(seam, true, "dotnet-bundle");
  let tailLen = 0;
  const checkMatches = (
    bytes: Buffer,
    reader: BinaryReader | undefined,
  ): number | null | undefined => {
    for (
      let index = bytes.indexOf(DOTNET_BUNDLE_SIGNATURE);
      index >= 0;
      index = bytes.indexOf(DOTNET_BUNDLE_SIGNATURE, index + 1)
    ) {
      if (index < 8) continue;
      const offset = (
        reader ?? new BinaryReader(bytes, true, "dotnet-bundle")
      ).word(index - 8, 64);
      if (
        offset === 0n ||
        source.size < 12 ||
        offset > BigInt(source.size - 12)
      )
        return null;
      return Number(offset);
    }
    return undefined;
  };
  const chunkSize = 64 * 1024;
  for (let start = 0; start < markerSearchEnd; start += chunkSize) {
    const chunk = await readExactArtifactSource(
      "dotnet-bundle",
      source,
      start,
      Math.min(chunkSize, markerSearchEnd - start),
      markerSearchEnd,
      signal,
    );
    if (tailLen > 0) {
      const headLen = Math.min(SEAM_CARRY, chunk.length);
      chunk.copy(seam, tailLen, 0, headLen);
      const seamResult = checkMatches(
        seam.subarray(0, tailLen + headLen),
        seamReader,
      );
      if (seamResult !== undefined)
        return seamResult === null ? undefined : seamResult;
    }
    const chunkResult = checkMatches(chunk, undefined);
    if (chunkResult !== undefined)
      return chunkResult === null ? undefined : chunkResult;
    if (chunk.length >= SEAM_CARRY) {
      chunk.copy(seam, 0, chunk.length - SEAM_CARRY);
      tailLen = SEAM_CARRY;
    }
  }
  return undefined;
};

export const readDotnetBundle = async (
  source: ByteSource,
  headerOffset: number,
  signal?: AbortSignal,
  limits: DotnetBundleReaderLimits = DEFAULT_DOTNET_BUNDLE_READER_LIMITS,
): Promise<DotnetBundle> => {
  const cursor = new BundleCursor(source, headerOffset, limits, signal);
  const majorVersion = await cursor.readNumber("u32");
  const minorVersion = await cursor.readNumber("u32");
  if (![1, 2, 6].includes(majorVersion) || minorVersion !== 0)
    throw new ArtifactReaderFailure(
      "unavailable",
      `Unsupported .NET bundle header ${majorVersion}.${minorVersion}; supported versions are 1.0, 2.0 and 6.0`,
    );
  const count = await cursor.readNumber("i32");
  if (count < 0) fail(".NET bundle entry count is negative");
  const minimumEntry = majorVersion === 6 ? 26 : 18;
  const afterBundleId = (majorVersion >= 2 ? 40 : 0) + count * minimumEntry;
  const invalidCount =
    1 + afterBundleId > cursor.remainingBytes
      ? ".NET bundle entry count cannot fit in the manifest"
      : undefined;
  if (count > limits.entry_count) {
    if (invalidCount !== undefined) fail(invalidCount);
    throw artifactReaderLimitFailure(
      "artifact_limits.dotnet_bundle.entry_count",
      limits.entry_count,
      "count",
      count,
    );
  }
  await cursor.string(afterBundleId, invalidCount);
  const manifestStart = BigInt(headerOffset);
  const configuration: { offset: number; size: number; type: number }[] = [];
  if (majorVersion >= 2) {
    for (const type of [3, 4]) {
      const offset = await cursor.nonnegativeI64();
      const size = await cursor.nonnegativeI64();
      if (!fitsBeforeManifest(offset, size, manifestStart))
        fail(
          ".NET bundle configuration location disagrees with its file table",
        );
      configuration.push({ offset: Number(offset), size: Number(size), type });
    }
    const flags = await cursor.u64();
    if (flags > 1n)
      throw new ArtifactReaderFailure(
        "unavailable",
        `Unsupported .NET bundle flags: ${flags}`,
      );
  }
  const files: DotnetBundleFile[] = [];
  const paths = new ArtifactPathRegistry({
    group: "dotnet_bundle",
    maxParts: limits.path_parts,
    maxNodes: limits.path_nodes,
  });
  let expandedBytes = 0n;
  for (let index = 0; index < count; index++) {
    abortIfNeeded(signal);
    const declaredOffset = await cursor.nonnegativeI64();
    const declaredSize = await cursor.nonnegativeI64();
    const declaredCompressedSize =
      majorVersion === 6 ? await cursor.nonnegativeI64() : 0n;
    const declaredStoredSize = declaredCompressedSize || declaredSize;
    if (!fitsBeforeManifest(declaredOffset, declaredStoredSize, manifestStart))
      fail(
        `.NET bundle entry crosses the manifest or file boundary (entry ${index + 1}, offset ${declaredOffset}, stored size ${declaredStoredSize})`,
      );
    const fileType = await cursor.readNumber("u8");
    const path = await cursor.string((count - index - 1) * minimumEntry);
    const offset = Number(declaredOffset);
    const storedSize = Number(declaredStoredSize);
    const compressedSize = Number(declaredCompressedSize);
    const fileSize = exactManifestInteger(declaredSize);
    const normalized = normalizeArtifactPath(path);
    paths.add(normalized, "file");
    if (fileSize > limits.member_bytes || compressedSize > limits.member_bytes)
      throw artifactReaderLimitFailure(
        "artifact_limits.dotnet_bundle.member_bytes",
        limits.member_bytes,
        "bytes",
        Math.max(fileSize, compressedSize),
      );
    expandedBytes += BigInt(fileSize);
    if (expandedBytes > BigInt(limits.expanded_bytes))
      throw artifactReaderLimitFailure(
        "artifact_limits.dotnet_bundle.expanded_bytes",
        limits.expanded_bytes,
        "bytes",
        expandedBytes,
      );
    files.push({
      path,
      offset,
      size: fileSize,
      compressedSize,
      storedSize,
      fileType,
    });
  }
  const ranges = files
    .filter((file) => file.storedSize > 0)
    .toSorted((a, b) => a.offset - b.offset);
  const interiorGaps: DotnetBundleGap[] = [];
  let end = ranges[0]?.offset ?? headerOffset;
  const gapUntil = (offset: number): void => {
    if (offset > end) interiorGaps.push({ offset: end, size: offset - end });
  };
  for (const file of ranges) {
    if (file.offset < end)
      fail(`Overlapping .NET bundle entries: ${file.path}`);
    gapUntil(file.offset);
    end = file.offset + file.storedSize;
  }
  gapUntil(headerOffset);
  for (const item of configuration) {
    if (item.offset === 0 && item.size === 0) continue;
    if (
      !files.some(
        (file) =>
          file.fileType === item.type &&
          file.offset === item.offset &&
          file.size === item.size &&
          file.compressedSize === 0,
      )
    )
      fail(".NET bundle configuration location disagrees with its file table");
  }
  return {
    majorVersion,
    minorVersion,
    headerOffset,
    manifestEnd: cursor.position,
    interiorGaps,
    files,
  };
};

export const findNonzeroGapBytes = async (
  source: ByteSource,
  gaps: readonly DotnetBundleGap[],
  signal?: AbortSignal,
): Promise<DotnetBundleNonzeroBytes | undefined> => {
  let count = 0;
  let firstOffset: number | undefined;
  for (const gap of gaps) {
    const end = gap.offset + gap.size;
    for (let start = gap.offset; start < end; start += GAP_SCAN_BYTES) {
      const chunk = await readExactArtifactSource(
        "dotnet-bundle",
        source,
        start,
        Math.min(GAP_SCAN_BYTES, end - start),
        end,
        signal,
      );
      for (const [index, byte] of chunk.entries()) {
        if (byte === 0) continue;
        count += 1;
        firstOffset ??= start + index;
      }
    }
  }
  return firstOffset === undefined ? undefined : { count, firstOffset };
};

class BundleCursor {
  #position: number;
  #cache = new BinaryReader(Buffer.alloc(0), true, "dotnet-bundle");
  #cacheOffset = 0;

  constructor(
    private readonly source: ByteSource,
    private readonly start: number,
    private readonly limits: DotnetBundleReaderLimits,
    private readonly signal?: AbortSignal,
  ) {
    this.#position = start;
  }

  get position(): number {
    return this.#position;
  }

  get remainingBytes(): number {
    return this.source.size - this.#position;
  }

  #requireRemaining(length: number): number {
    const remaining = this.remainingBytes;
    if (length > remaining)
      throw truncatedArtifact(
        "dotnet-bundle",
        "Truncated .NET bundle manifest",
        {
          offset: this.#position,
          availableBytes: remaining,
          requiredBytes: length,
        },
      );
    return remaining;
  }

  async #advance(length: number): Promise<number> {
    abortIfNeeded(this.signal);
    const remaining = this.#requireRemaining(length);
    const consumed = this.#position - this.start;
    if (consumed + length > this.limits.metadata_bytes)
      throw artifactReaderLimitFailure(
        "artifact_limits.dotnet_bundle.metadata_bytes",
        this.limits.metadata_bytes,
        "bytes",
        consumed + length,
      );
    const cached = this.#position - this.#cacheOffset;
    if (cached < 0 || cached + length > this.#cache.bytes.length) {
      const cacheOffset = this.#position;
      const bytes = await readExactArtifactSource(
        "dotnet-bundle",
        this.source,
        cacheOffset,
        Math.min(
          Math.max(length, 64 * 1024),
          remaining,
          this.limits.metadata_bytes - consumed,
        ),
        this.source.size,
        this.signal,
      );
      this.#cache = new BinaryReader(bytes, true, "dotnet-bundle");
      this.#cacheOffset = cacheOffset;
    }
    const at = this.#position - this.#cacheOffset;
    this.#position += length;
    return at;
  }

  async readNumber(kind: "u8" | "u32" | "i32"): Promise<number> {
    const at = await this.#advance(kind === "u8" ? 1 : 4);
    return this.#cache[kind](at);
  }

  async nonnegativeI64(): Promise<bigint> {
    const at = await this.#advance(8);
    const value = this.#cache.i64(at);
    if (value < 0n) fail(".NET bundle offset or size is negative");
    return value;
  }

  async u64(): Promise<bigint> {
    const at = await this.#advance(8);
    return this.#cache.word(at, 64);
  }

  async string(
    minimumTailBytes: number,
    invalidLayout?: string,
  ): Promise<string> {
    let length = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = await this.readNumber("u8");
      if (shift === 28 && byte > 7) fail("Invalid .NET bundle string length");
      length += (byte & 127) * 2 ** shift;
      if ((byte & 128) !== 0) continue;
      if (invalidLayout !== undefined) {
        this.#requireRemaining(length);
        fail(invalidLayout);
      }
      this.#requireRemaining(length + minimumTailBytes);
      if (length > this.limits.string_bytes)
        throw artifactReaderLimitFailure(
          "artifact_limits.dotnet_bundle.string_bytes",
          this.limits.string_bytes,
          "bytes",
          length,
        );
      const at = await this.#advance(length);
      const bytes = this.#cache.range(at, length, "manifest string");
      try {
        return decodeStrictUtf8(bytes, "preserve");
      } catch (cause) {
        throw malformedArtifact(
          "dotnet-bundle",
          "Invalid UTF-8 in .NET bundle manifest",
          { cause, offset: this.#cacheOffset + at, field: "manifest-string" },
        );
      }
    }
    return fail("Invalid .NET bundle string length");
  }
}

const fitsBeforeManifest = (
  offset: bigint,
  size: bigint,
  manifestStart: bigint,
): boolean => offset <= manifestStart && size <= manifestStart - offset;

const exactManifestInteger = (value: bigint): number => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    throw artifactFixedLimitFailure(
      {
        name: "The .NET bundle exact integer range",
        kind: "parser",
        limit: Number.MAX_SAFE_INTEGER,
        unit: "integer units",
      },
      `A .NET bundle offset or size of ${String(value)} is above the exact integer range of ${String(Number.MAX_SAFE_INTEGER)}.`,
    );
  return Number(value);
};

const fail = (message: string): never => {
  throw malformedArtifact("dotnet-bundle", message);
};
