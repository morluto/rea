import { ParseFailureError } from "../domain/parseFailure.js";
import { DEFAULT_NATIVE_STRUCTURE_BYTES } from "../domain/binaryContainer.js";
import type { ByteSource } from "../domain/byteSource.js";
import { parseNativeExportsFromHandle } from "../domain/native/nativeExportParser.js";

export const UNIFFI_EXPORT_SCAN_BYTES = 256 * 1024;
export const UNIFFI_EXPORT_SCAN_NAMES = 8192;
const SCAN_BLOCK_BYTES = 16 * 1024;
const SCAN_SERVED_BYTES = 16 * UNIFFI_EXPORT_SCAN_BYTES;
const READS_PER_PAUSE = 64;
const CONTRACT_PREFIX = "ffi_";
const CONTRACT_SUFFIX = "_uniffi_contract_version";

class ScanBound extends Error {}

export interface UniffiExportConvention {
  readonly namespace: string | null;
}

export const findUniffiExportConvention = async (
  read: (offset: number, bytes: number) => Promise<Buffer>,
  size: number,
  path: string,
  pause: () => Promise<void>,
): Promise<UniffiExportConvention | null> => {
  const blocks = new Map<number, Buffer>();
  let fetched = 0;
  let served = 0;
  let reads = 0;
  const block = async (index: number): Promise<Buffer> => {
    const cached = blocks.get(index);
    if (cached !== undefined) return cached;
    const offset = index * SCAN_BLOCK_BYTES;
    const length = Math.min(SCAN_BLOCK_BYTES, size - offset);
    if (length > UNIFFI_EXPORT_SCAN_BYTES - fetched) throw new ScanBound();
    fetched += length;
    const bytes = await read(offset, length);
    blocks.set(index, bytes);
    return bytes;
  };
  const source: ByteSource = {
    size,
    readRange: async (offset, length) => {
      reads += 1;
      if (reads % READS_PER_PAUSE === 0) await pause();
      const end = Math.min(size, offset + length);
      if (end - offset > SCAN_SERVED_BYTES - served) throw new ScanBound();
      served += Math.max(0, end - offset);
      const parts: Buffer[] = [];
      for (
        let index = Math.floor(offset / SCAN_BLOCK_BYTES);
        index * SCAN_BLOCK_BYTES < end;
        index += 1
      ) {
        const start = index * SCAN_BLOCK_BYTES;
        parts.push(
          (await block(index)).subarray(
            Math.max(0, offset - start),
            end - start,
          ),
        );
      }
      return Buffer.concat(parts);
    },
  };
  let exports;
  try {
    exports = await parseNativeExportsFromHandle(
      source,
      { path, sha256: "0".repeat(64), bytes: size },
      pause,
      {
        rows: UNIFFI_EXPORT_SCAN_NAMES,
        structureBytes: DEFAULT_NATIVE_STRUCTURE_BYTES,
        textBytes: UNIFFI_EXPORT_SCAN_BYTES,
      },
    );
  } catch (cause: unknown) {
    if (cause instanceof ScanBound || cause instanceof ParseFailureError)
      return null;
    throw cause;
  }
  if (exports.format !== "pe" || exports.export_directory === null) return null;
  let metadata = false;
  for (const { name } of exports.exports) {
    if (name === null) continue;
    if (
      name.startsWith(CONTRACT_PREFIX) &&
      name.endsWith(CONTRACT_SUFFIX) &&
      name.length > CONTRACT_PREFIX.length + CONTRACT_SUFFIX.length
    )
      return {
        namespace: name.slice(CONTRACT_PREFIX.length, -CONTRACT_SUFFIX.length),
      };
    if (name.startsWith("UNIFFI_META_")) metadata = true;
  }
  return metadata ? { namespace: null } : null;
};
