import { BINARY_GUID_BYTES, formatBinaryGuid } from "../domain/binaryGuid.js";
import { createBinaryReaderCache } from "../domain/binaryContainer.js";
import { Buffer } from "node:buffer";

export const GUID_LENGTH = BINARY_GUID_BYTES;

const guidReader = createBinaryReaderCache(true, "UEFI GUID");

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

export const FFS2_FILE_SYSTEM_GUID = "8c8ce578-8a3d-4f1c-9935-896185c32dd3";

export const FFS3_FILE_SYSTEM_GUID = "5473c07a-3dcb-4dca-bd6f-1e9689e7349a";
