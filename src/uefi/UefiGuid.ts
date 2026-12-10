import { BINARY_GUID_BYTES, formatBinaryGuid } from "../domain/binaryGuid.js";
import { createBinaryReaderCache } from "../domain/binaryContainer.js";
import { Buffer } from "node:buffer";

/** UEFI GUIDs are 16 raw bytes rendered as 8-4-4-4-12 hex digits. */
export const GUID_LENGTH = BINARY_GUID_BYTES;

const guidReader = createBinaryReaderCache(true, "UEFI GUID");

/**
 * Format a raw GUID with UEFI mixed-endian decoding: the first data word and
 * the two following words read little-endian, the remaining eight bytes keep
 * their written order. Returns null outside mapped bounds; null is an
 * observation, never a guessed identifier.
 */
export function formatGuidLittleEndian(
  buffer: Buffer,
  offset: number,
): string | null {
  if (offset < 0 || offset + GUID_LENGTH > buffer.length) {
    return null;
  }
  return formatBinaryGuid(guidReader(buffer), offset);
}

const GUID_TEXT =
  /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/u;

/**
 * Encode a GUID in the same mixed-endian layout `formatGuidLittleEndian`
 * reads, for searching raw images for a known signature. Only canonical
 * lowercase 8-4-4-4-12 text is accepted, so a typo in a constant fails at load
 * time instead of producing a signature that never matches.
 */
export function guidBytesLittleEndian(guid: string): Buffer {
  const parts = GUID_TEXT.exec(guid);
  if (parts === null) throw new Error(`invalid GUID text ${guid}`);
  const out = Buffer.alloc(GUID_LENGTH);
  out.writeUInt32LE(Number.parseInt(parts[1]!, 16), 0);
  out.writeUInt16LE(Number.parseInt(parts[2]!, 16), 4);
  out.writeUInt16LE(Number.parseInt(parts[3]!, 16), 6);
  Buffer.from(`${parts[4]!}${parts[5]!}`, "hex").copy(out, 8);
  return out;
}

/**
 * FFS2 container GUID (PI Specification, firmware file system 2).
 * Raw bytes: 78 E5 8C 8C 3D 8A 1C 4F 99 35 89 61 85 C3 2D D3.
 */
export const FFS2_FILE_SYSTEM_GUID = "8c8ce578-8a3d-4f1c-9935-896185c32dd3";

/**
 * FFS3 container GUID (PI Specification, firmware file system 3).
 * Raw bytes: 7A C0 73 54 CB 3D CA 4D BD 6F 1E 96 89 E7 34 9A.
 */
export const FFS3_FILE_SYSTEM_GUID = "5473c07a-3dcb-4dca-bd6f-1e9689e7349a";
