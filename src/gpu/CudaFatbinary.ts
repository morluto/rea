import { BinaryReader, matchesMagic } from "../domain/binaryContainer.js";
import type { GpuObject } from "../domain/gpu/gpuCodeObjects.js";
import { assertArtifactReadActive } from "../resources/index.js";
import {
  gpuCount,
  nextGpuContainerOffset,
  rejectGpu,
  rejectTruncatedGpuRange,
  type GpuSource,
} from "./GpuSource.js";
import { gpuObject, recordDeclaredGpuDecodedSize } from "./GpuObject.js";
const CUDA_FATBINARY = "cuda-fatbinary";
const CUDA_FATBIN_FORMAT = "cuda-fatbin";
export const CUDA_FATBINARY_MAGIC = Buffer.from([0x50, 0xed, 0x55, 0xba]);
export const CUDA_FATBINARY_HEADER_BYTES = 16;
export async function* readCudaFatbinary(
  source: GpuSource,
  signal?: AbortSignal,
): AsyncGenerator<{ row: GpuObject; declaredDecodedSize: number | bigint }> {
  let base = 0;
  while (base < source.size) {
    const headerBytes = await source.read(
      base,
      Math.min(CUDA_FATBINARY_HEADER_BYTES, source.size - base),
    );
    if (!matchesMagic(headerBytes, CUDA_FATBINARY_MAGIC))
      rejectGpu("Unexpected bytes between CUDA fatbinary records");
    if (headerBytes.length < CUDA_FATBINARY_HEADER_BYTES)
      rejectTruncatedGpuRange("CUDA fatbinary header is truncated", {
        format: CUDA_FATBIN_FORMAT,
        offset: base,
        availableBytes: headerBytes.length,
        requiredBytes: CUDA_FATBINARY_HEADER_BYTES,
      });
    const header = new BinaryReader(headerBytes, true, CUDA_FATBINARY);
    if (header.u16(4) !== 1 || header.u16(6) < 16)
      rejectGpu("Unsupported CUDA fatbinary header");
    const start = base + header.u16(6),
      length = gpuCount(header.word(8, 64));
    if (start > source.size)
      rejectTruncatedGpuRange("CUDA fatbinary header is truncated", {
        format: CUDA_FATBIN_FORMAT,
        offset: base,
        availableBytes: source.size - base,
        requiredBytes: header.u16(6),
      });
    if (length > source.size - start)
      rejectTruncatedGpuRange("CUDA fatbinary extent is truncated", {
        format: CUDA_FATBIN_FORMAT,
        offset: start,
        field: "payload",
        availableBytes: source.size - start,
        requiredBytes: length,
      });
    const end = start + length;
    for (let position = start; position < end;) {
      assertArtifactReadActive(signal);
      if (end - position < 64) rejectGpu("CUDA entry header is truncated");
      const h = new BinaryReader(
        await source.read(position, 64),
        true,
        CUDA_FATBINARY,
      );
      const kind = h.u16(0),
        version = h.u16(2),
        width = h.u32(4);
      const padded = gpuCount(h.word(8, 64)),
        encoded = h.u32(16),
        flags = h.word(40, 64);
      if (
        width < 64 ||
        width > end - position ||
        padded > end - position - width ||
        encoded > padded
      )
        rejectGpu("CUDA entry extent is invalid");
      const compressed = (flags & 0xb000n) !== 0n;
      const row = gpuObject(source, {
        offset: position + width,
        size: compressed ? encoded : padded,
        kind: kind === 1 ? "ptx" : kind === 2 ? "cubin" : "unknown",
        metadata: { offset: position, size: width },
      });
      const architectureSuffix =
        (flags & 0x100000n) !== 0n
          ? "a"
          : (flags & 0x200000n) !== 0n
            ? "f"
            : "";
      row.target = `sm_${h.u32(28)}${architectureSuffix}`;
      row.raw_flags = `0x${flags.toString(16)}`;
      row.compression =
        (flags & 0x8000n) !== 0n && (flags & 0x2000n) === 0n
          ? "zstd"
          : (flags & 0x2000n) !== 0n && (flags & 0x8000n) === 0n
            ? "lz4"
            : compressed
              ? "unsupported"
              : "none";
      row.compression_id = compressed ? `cuda-flags:${row.raw_flags}` : null;
      const declaredDecodedSize = compressed ? h.word(56, 64) : padded;
      if (compressed && (encoded === 0 || declaredDecodedSize === 0n))
        rejectGpu("Compressed CUDA entry has an empty declared extent");
      if (version !== 0x101) {
        row.compression = "unsupported";
        row.target = null;
        row.decoded_size = null;
        row.limitations.push(
          `CUDA entry version 0x${version.toString(16)} is not decoded`,
        );
      } else {
        recordDeclaredGpuDecodedSize(row, declaredDecodedSize);
      }
      if (row.compression === "unsupported")
        row.limitations.push(
          "This CUDA compression/version is not supported; original encoded bytes and target declarations remain located",
        );
      yield { row, declaredDecodedSize };
      position += width + padded;
    }
    base = await nextGpuContainerOffset(source, end, signal);
  }
}
