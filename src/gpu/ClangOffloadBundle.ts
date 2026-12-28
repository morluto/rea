import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { scheduler } from "node:timers/promises";
import type { GpuObject } from "../domain/gpu/gpuCodeObjects.js";
import {
  BinaryFormatFailure,
  BinaryReader,
  BinaryResourceFailure,
} from "../domain/binaryContainer.js";
import { assertArtifactReadActive } from "../resources/index.js";
import {
  DEFAULT_GPU_OBJECT_BYTES,
  DEFAULT_GPU_PARSER_ENTRIES,
  DEFAULT_GPU_REPORT_BYTES,
  DEFAULT_GPU_TOKEN_BYTES,
  GPU_OBJECT_BYTES_LIMIT,
  type GpuCodeObjectsBudgets,
} from "../domain/gpu/gpuCodeObjectsBudgets.js";
import {
  CONTAINER_SCAN_CHUNK_BYTES,
  gpuCount,
  rejectGpu,
  rejectTruncatedGpuRange,
  type GpuSource,
} from "./GpuSource.js";
import { gpuObject } from "./GpuObject.js";
import {
  isAmdGpuBundleId,
  readAmdGpuBundleTarget,
  type AmdGpuTargetIdentity,
} from "./AmdGpuTarget.js";
export const CLANG_BUNDLE_MAGIC = Buffer.from("__CLANG_OFFLOAD_BUNDLE__");
export const CCOB_MAGIC = Buffer.from("CCOB");
export const CLANG_BUNDLE_HEADER_BYTES = 32;
export const CCOB_MIN_HEADER_BYTES = 20;
const CLANG_BUNDLE_ENTRY_BYTES = 24;
const HIP_BUNDLE_FORMAT = "hip-bundle";
export const readClangBundleDirectory = async (
  source: GpuSource,
  base: number,
  signal?: AbortSignal,
  budgets?: Pick<
    GpuCodeObjectsBudgets,
    "maxParserEntries" | "maxTokenBytes" | "maxReportBytes"
  >,
): Promise<{
  declarations: { object: GpuObject; amdTarget: AmdGpuTargetIdentity | null }[];
  end: number;
}> => {
  const maxEntries = budgets?.maxParserEntries ?? DEFAULT_GPU_PARSER_ENTRIES;
  const maxIdBytes = budgets?.maxTokenBytes ?? DEFAULT_GPU_TOKEN_BYTES;
  const maxDirectoryBytes = budgets?.maxReportBytes ?? DEFAULT_GPU_REPORT_BYTES;
  const header = await source.read(
    base,
    Math.min(CLANG_BUNDLE_HEADER_BYTES, source.size - base),
  );
  if (!header.subarray(0, CLANG_BUNDLE_MAGIC.length).equals(CLANG_BUNDLE_MAGIC))
    rejectGpu("Invalid Clang offload bundle magic");
  if (header.length < CLANG_BUNDLE_HEADER_BYTES)
    rejectTruncatedGpuRange("Clang offload bundle header is truncated", {
      format: HIP_BUNDLE_FORMAT,
      offset: base,
      availableBytes: header.length,
      requiredBytes: CLANG_BUNDLE_HEADER_BYTES,
    });
  const declaredCount = new BinaryReader(
    header,
    true,
    "clang offload bundle",
  ).word(CLANG_BUNDLE_MAGIC.length, 64);
  const sourceEnd = BigInt(source.size);
  const firstEntry = base + CLANG_BUNDLE_HEADER_BYTES;
  if (
    declaredCount * BigInt(CLANG_BUNDLE_ENTRY_BYTES) >
    sourceEnd - BigInt(firstEntry)
  )
    rejectGpu("Clang offload bundle directory is truncated");
  const count = gpuCount(declaredCount);
  if (count > maxEntries)
    throw new BinaryResourceFailure(
      "structure",
      maxEntries,
      "HIP bundle entry count exceeds the inventory budget",
      "hip-bundle-entries",
      "entries",
      { lowerBound: count },
    );
  const declarations: {
    object: GpuObject;
    amdTarget: AmdGpuTargetIdentity | null;
  }[] = [];
  let position = firstEntry;
  let firstPayload = sourceEnd;
  let lastPayloadEnd = firstEntry;
  for (let index = 0; index < count; index++) {
    if (index % 256 === 0) {
      await scheduler.yield();
      assertArtifactReadActive(signal);
    }
    const entry = new BinaryReader(
      await source.read(position, CLANG_BUNDLE_ENTRY_BYTES),
      true,
      "clang offload bundle",
    );
    const rawOffset = BigInt(base) + entry.word(0, 64);
    const rawSize = entry.word(8, 64);
    const rawNameSize = entry.word(16, 64);
    if (rawOffset > sourceEnd || rawSize > sourceEnd - rawOffset)
      rejectGpu("HIP entry range is outside its bundle");
    const offset = Number(rawOffset);
    const size = Number(rawSize);
    if (rawSize > 0n) {
      if (rawOffset < firstPayload) firstPayload = rawOffset;
      lastPayloadEnd = Math.max(lastPayloadEnd, offset + size);
    }

    const nameOffset = position + CLANG_BUNDLE_ENTRY_BYTES;
    const remainingEntries = count - index - 1;
    const minimumDirectoryEnd =
      BigInt(nameOffset + remainingEntries * CLANG_BUNDLE_ENTRY_BYTES) +
      rawNameSize;
    if (minimumDirectoryEnd > sourceEnd)
      rejectGpu("HIP bundle ID or following entry is outside its bundle");
    if (minimumDirectoryEnd > firstPayload)
      rejectGpu("HIP entry overlaps its bundle directory");
    const nameSize = Number(rawNameSize);
    if (nameSize > maxIdBytes) {
      const lastId =
        remainingEntries === 0 &&
        (minimumDirectoryEnd === sourceEnd || lastPayloadEnd === source.size);
      throw new BinaryResourceFailure(
        "structure",
        maxIdBytes,
        `HIP bundle ID exceeds ${String(maxIdBytes)} bytes`,
        "hip-bundle-id-bytes",
        "bytes",
        lastId ? nameSize : { lowerBound: nameSize },
      );
    }
    const minimumDirectoryBytes = Number(minimumDirectoryEnd) - base;
    if (minimumDirectoryBytes > maxDirectoryBytes)
      throw new BinaryResourceFailure(
        "structure",
        maxDirectoryBytes,
        "HIP bundle directory exceeds its retained byte budget",
        "hip-bundle-directory-bytes",
        "bytes",
        { lowerBound: minimumDirectoryBytes },
      );
    let name: string;
    try {
      name = decodeStrictUtf8(
        await source.read(nameOffset, nameSize),
        "preserve",
      );
    } catch (cause) {
      if (cause instanceof TypeError)
        return rejectGpu("HIP bundle ID is not valid UTF-8");
      throw cause;
    }

    const row = gpuObject(source, {
      offset,
      size,
      kind: name.startsWith("host-")
        ? "host"
        : isAmdGpuBundleId(name)
          ? "amdgpu"
          : "unknown",
      metadata: { offset: position, size: CLANG_BUNDLE_ENTRY_BYTES + nameSize },
    });
    row.bundle_id = name;
    const amdTarget = readAmdGpuBundleTarget(name);
    row.target = amdTarget?.key ?? null;
    declarations.push({ object: row, amdTarget });
    position = nameOffset + nameSize;
  }
  return { declarations, end: Math.max(position, lastPayloadEnd) };
};
export const readCcobHeader = (
  bytes: Buffer,
  remaining: number,
  offset = 0,
) => {
  if (!bytes.subarray(0, CCOB_MAGIC.length).equals(CCOB_MAGIC))
    rejectGpu("Invalid CCOB magic");
  if (bytes.length < 6)
    rejectTruncatedGpuRange("CCOB header is truncated", {
      format: HIP_BUNDLE_FORMAT,
      offset,
      availableBytes: bytes.length,
      requiredBytes: CCOB_MIN_HEADER_BYTES,
    });
  const reader = new BinaryReader(bytes, true, "ccob");
  const version = reader.u16(4);
  if (version !== 1 && version !== 2 && version !== 3)
    throw new BinaryFormatFailure(
      "unsupported",
      `Unsupported CCOB version ${version}`,
    );
  const width = version === 1 ? 20 : version === 2 ? 24 : 32;
  if (bytes.length < width)
    rejectTruncatedGpuRange(
      version === 2
        ? "CCOB v2 header is truncated"
        : version === 3
          ? "CCOB v3 header is truncated"
          : "CCOB header is truncated",
      {
        format: HIP_BUNDLE_FORMAT,
        offset,
        availableBytes: bytes.length,
        requiredBytes: width,
      },
    );
  const method = reader.u16(6);
  let total: number, decoded: bigint, hash: bigint;
  if (version === 1) {
    total = remaining;
    decoded = reader.word(8, 32);
    hash = reader.word(12, 64);
  } else if (version === 2) {
    total = reader.u32(8);
    decoded = reader.word(12, 32);
    hash = reader.word(16, 64);
  } else {
    total = gpuCount(reader.word(8, 64));
    decoded = reader.word(16, 64);
    hash = reader.word(24, 64);
  }
  if (total < width) rejectGpu("CCOB declared extent is invalid");
  if (total > remaining)
    rejectTruncatedGpuRange("CCOB payload is truncated", {
      format: HIP_BUNDLE_FORMAT,
      offset: offset + width,
      field: "payload",
      availableBytes: remaining - width,
      requiredBytes: total - width,
    });
  return { version, method, width, total, decoded, hash };
};

export const findLegacyCcobRecoveryTotal = async (
  source: GpuSource,
  base: number,
  maxObjectBytes: number = DEFAULT_GPU_OBJECT_BYTES,
): Promise<number> => {
  const maxStart = Math.min(source.size, base + maxObjectBytes);
  const searchEnd = Math.min(source.size, maxStart + CCOB_MAGIC.length);
  const maxChunk = Math.max(
    1,
    Math.min(CONTAINER_SCAN_CHUNK_BYTES, maxObjectBytes),
  );
  let position = base + 20;
  const seam = Buffer.allocUnsafe(6);
  let tailLen = 0;
  while (position < searchEnd) {
    const bytes = await source.read(
      position,
      Math.min(maxChunk, searchEnd - position),
    );
    if (bytes.length === 0) break;
    if (tailLen > 0) {
      const headLen = Math.min(3, bytes.length);
      bytes.copy(seam, tailLen, 0, headLen);
      const seamIndex = seam.subarray(0, tailLen + headLen).indexOf("CCOB");
      if (seamIndex >= 0) {
        const matchOffset = position - tailLen + seamIndex;
        if (matchOffset <= maxStart) return matchOffset - base;
        break;
      }
    }
    const index = bytes.indexOf("CCOB");
    if (index >= 0) {
      const matchOffset = position + index;
      if (matchOffset <= maxStart) return matchOffset - base;
      break;
    }
    if (bytes.length >= 3) {
      bytes.copy(seam, 0, bytes.length - 3, bytes.length);
      tailLen = 3;
    } else {
      const total = tailLen + bytes.length;
      if (total <= 3) {
        bytes.copy(seam, tailLen);
        tailLen = total;
      } else {
        const drop = total - 3;
        seam.copyWithin(0, drop, tailLen);
        bytes.copy(seam, tailLen - drop);
        tailLen = 3;
      }
    }
    position += bytes.length;
  }
  if (maxStart < source.size)
    throw new BinaryResourceFailure(
      "structure",
      maxObjectBytes,
      `Legacy CCOB v1 extent exceeds the ${String(maxObjectBytes)}-byte decoding budget`,
      GPU_OBJECT_BYTES_LIMIT,
      "bytes",
    );
  return source.size - base;
};
