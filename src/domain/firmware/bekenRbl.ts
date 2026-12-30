import { crc32 } from "node:zlib";

import { BinaryReader } from "../binaryContainer.js";
import {
  malformedInput,
  truncatedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

export const BEKEN_RBL_HEADER_SIZE = 96;
export const BEKEN_RBL_HEADER_CRC_OFFSET = 92;
export const BEKEN_RBL_MAGIC_BYTES = [0x52, 0x42, 0x4c, 0x00] as const;

export const BEKEN_RBL_ENCRYPTION_NAMES = [
  "none",
  "xor",
  "aes256",
  "unknown",
] as const;
export type BekenRblEncryptionName =
  (typeof BEKEN_RBL_ENCRYPTION_NAMES)[number];

export const BEKEN_RBL_COMPRESSION_NAMES = [
  "none",
  "gzip",
  "quicklz",
  "fastlz",
  "unknown",
] as const;
export type BekenRblCompressionName =
  (typeof BEKEN_RBL_COMPRESSION_NAMES)[number];

export const FNV1A_32_OFFSET_BASIS = 0x811c9dc5;
export const FNV1A_32_PRIME = 0x01000193;

export const BEKEN_RBL_INVENTORY_SCOPE =
  "Beken RBL inventory parses the 96-byte little-endian rt_ota_rbl_hdr container header, checks header and payload CRC-32 values, verifies the FNV-1a 32-bit raw hash on unencrypted, uncompressed payloads with no unknown algorithm bits, and exposes payload.bin (plain) or payload.stored (encrypted, compressed, or unknown algorithm). Encrypted payloads are marked encrypted and refused on extraction; compressed payloads are stored as-is without decompression, and nothing is executed.";

const ENCRYPTION_BY_ID: Readonly<Record<number, BekenRblEncryptionName>> = {
  0: "none",
  1: "xor",
  2: "aes256",
};

const COMPRESSION_BY_ID: Readonly<Record<number, BekenRblCompressionName>> = {
  0: "none",
  1: "gzip",
  2: "quicklz",
  3: "fastlz",
};

export interface BekenRblHeaderFields {
  readonly algo: number;
  readonly encryptionId: number;
  readonly encryption: BekenRblEncryptionName;
  readonly compressionId: number;
  readonly compression: BekenRblCompressionName;
  readonly unknownAlgoBits: number;
  readonly encrypted: boolean;
  readonly compressed: boolean;
  readonly timestamp: number;
  readonly name: string;
  readonly version: string;
  readonly sn: string;
  readonly payloadCrc32: number;
  readonly rawHash: number;
  readonly rawSize: number;
  readonly packageSize: number;
  readonly headerCrc32: number;
  readonly computedHeaderCrc32: number;
}

export type BekenRblParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"truncated">;

export const hasBekenRblMagic = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => {
  if (prefix.length >= BEKEN_RBL_MAGIC_BYTES.length)
    return BEKEN_RBL_MAGIC_BYTES.every((byte, index) => prefix[index] === byte);
  return (
    fileSize === BEKEN_RBL_MAGIC_BYTES.length - 1 &&
    prefix.length === fileSize &&
    prefix.every((byte, index) => byte === BEKEN_RBL_MAGIC_BYTES[index])
  );
};

export const updateFnv1a32 = (state: number, bytes: Uint8Array): number => {
  let hash = state >>> 0;
  for (const byte of bytes) {
    hash = Math.imul((hash ^ byte) >>> 0, FNV1A_32_PRIME) >>> 0;
  }
  return hash;
};

export const fnv1a32 = (bytes: Uint8Array): number =>
  updateFnv1a32(FNV1A_32_OFFSET_BASIS, bytes);

const decodeFixedString = (
  reader: BinaryReader,
  offset: number,
  length: number,
  field: "name" | "version" | "sn",
): Result<string, BekenRblParseError> => {
  const raw = reader.range(offset, length, `RBL ${field}`);
  const nul = raw.indexOf(0);
  const text = decodeUtf8PreservingBomOrNull(
    nul === -1 ? raw : raw.subarray(0, nul),
  );
  if (text === null)
    return err(
      malformedInput(
        "beken-rbl",
        `byte offset ${String(offset)}: RBL ${field} field contains invalid UTF-8`,
        { offset, field },
      ),
    );
  return ok(text);
};

export const parseBekenRblHeader = (
  bytes: Uint8Array,
): Result<BekenRblHeaderFields, BekenRblParseError> => {
  if (bytes.length < BEKEN_RBL_HEADER_SIZE)
    return err(
      truncatedInput(
        "beken-rbl",
        `Beken RBL header is truncated: ${String(bytes.length)} bytes, expected ${String(BEKEN_RBL_HEADER_SIZE)}`,
        {
          offset: 0,
          field: "rbl_header",
          extent: {
            availableBytes: bytes.length,
            requiredBytes: BEKEN_RBL_HEADER_SIZE,
          },
        },
      ),
    );
  const reader = new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, BEKEN_RBL_HEADER_SIZE),
    true,
    "beken-rbl",
  );
  const magic = reader.range(0, BEKEN_RBL_MAGIC_BYTES.length, "RBL magic");
  if (!BEKEN_RBL_MAGIC_BYTES.every((byte, index) => magic[index] === byte))
    return err(
      malformedInput(
        "beken-rbl",
        `Beken RBL magic mismatch: expected 52424c00, found ${magic.toString("hex")}`,
        { offset: 0, field: "magic" },
      ),
    );
  const algo = reader.u32(0x04);
  const encryptionId = algo & 0xff;
  const compressionId = (algo >>> 8) & 0xff;
  const unknownAlgoBits = (algo >>> 16) & 0xffff;
  const encryption = ENCRYPTION_BY_ID[encryptionId] ?? "unknown";
  const compression = COMPRESSION_BY_ID[compressionId] ?? "unknown";
  const encrypted = encryptionId !== 0;
  const compressed = compressionId !== 0;
  const timestamp = reader.u32(0x08);

  const name = decodeFixedString(reader, 0x0c, 16, "name");
  if (!name.ok) return name;
  const version = decodeFixedString(reader, 0x1c, 24, "version");
  if (!version.ok) return version;
  const sn = decodeFixedString(reader, 0x34, 24, "sn");
  if (!sn.ok) return sn;

  const payloadCrc32 = reader.u32(0x4c);
  const rawHash = reader.u32(0x50);
  const rawSize = reader.u32(0x54);
  const packageSize = reader.u32(0x58);
  const headerCrc32 = reader.u32(0x5c);
  const computedHeaderCrc32 =
    crc32(reader.bytes.subarray(0, BEKEN_RBL_HEADER_CRC_OFFSET)) >>> 0;

  if (
    !encrypted &&
    !compressed &&
    unknownAlgoBits === 0 &&
    rawSize > packageSize
  )
    return err(
      malformedInput(
        "beken-rbl",
        `byte offset 84: plain RBL size_raw (${String(rawSize)}) exceeds size_package (${String(packageSize)})`,
        { offset: 0x54, field: "size_raw" },
      ),
    );

  return ok({
    algo,
    encryptionId,
    encryption,
    compressionId,
    compression,
    unknownAlgoBits,
    encrypted,
    compressed,
    timestamp,
    name: name.value,
    version: version.value,
    sn: sn.value,
    payloadCrc32,
    rawHash,
    rawSize,
    packageSize,
    headerCrc32,
    computedHeaderCrc32,
  });
};
