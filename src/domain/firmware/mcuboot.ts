import { flagNames } from "../../kernel/flagNames.js";
import { BinaryReader } from "../binaryContainer.js";
import {
  malformedInput,
  truncatedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";

export const MCUBOOT_MAGIC = 0x96f3b83d;
export const MCUBOOT_LEGACY_V1_MAGIC = 0x96f3b83c;
export const MCUBOOT_HEADER_MIN_BYTES = 32;
export const MCUBOOT_TLV_INFO_BYTES = 4;
export const MCUBOOT_TLV_RECORD_HEADER_BYTES = 4;
export const MCUBOOT_PROTECTED_TLV_MAGIC = 0x6908;
export const MCUBOOT_TLV_MAGIC = 0x6907;
export const MCUBOOT_INLINE_TLV_LIMIT = 128;

export const MCUBOOT_V1_REFUSAL =
  "Legacy MCUboot v1 images (magic 0x96f3b83c) are not supported; only 0x96f3b83d MCUboot images are decoded.";

export const MCUBOOT_INVENTORY_SCOPE =
  "MCUboot inventory parses the little-endian 0x96f3b83d image header and optional 0x6908 protected and 0x6907 unprotected TLV areas, checks unencrypted SHA-256/SHA-384/SHA-512 image digests against header + payload + protected TLVs, and exposes payload.bin and present TLV blocks. Signatures are not cryptographically verified, wrapped encryption keys are not copied into metadata, encrypted or compressed payloads are not decrypted or decompressed, and nothing is executed.";

const FLAG_BITS: readonly [number, McubootFlagName][] = [
  [0x00000001, "pic"],
  [0x00000004, "encrypted-aes128"],
  [0x00000008, "encrypted-aes256"],
  [0x00000010, "non-bootable"],
  [0x00000020, "ram-load"],
  [0x00000100, "rom-fixed"],
  [0x00000200, "compressed-lzma1"],
  [0x00000400, "compressed-lzma2"],
  [0x00000800, "compressed-arm-thumb"],
];

export const MCUBOOT_FLAG_NAMES = [
  "pic",
  "encrypted-aes128",
  "encrypted-aes256",
  "non-bootable",
  "ram-load",
  "rom-fixed",
  "compressed-lzma1",
  "compressed-lzma2",
  "compressed-arm-thumb",
] as const;
export type McubootFlagName = (typeof MCUBOOT_FLAG_NAMES)[number];

const KNOWN_FLAGS_MASK = FLAG_BITS.reduce((mask, [bit]) => mask | bit, 0) >>> 0;
const ENCRYPTED_FLAGS_MASK = 0x00000004 | 0x00000008;
const COMPRESSED_FLAGS_MASK = 0x00000200 | 0x00000400 | 0x00000800;

const TLV_TYPE_NAMES: Readonly<Record<number, string>> = {
  0x01: "keyhash",
  0x02: "pubkey",
  0x10: "sha256",
  0x11: "sha384",
  0x12: "sha512",
  0x20: "rsa2048-pss",
  0x21: "ecdsa224",
  0x22: "ecdsa-sig",
  0x23: "rsa3072-pss",
  0x24: "ed25519",
  0x25: "sig-pure",
  0x40: "dependency",
  0x50: "sec-cnt",
  0x60: "boot-record",
  0x70: "decomp-size",
  0x71: "decomp-sha",
  0x72: "decomp-signature",
  0x73: "comp-dec-size",
  0x74: "uuid-vid",
  0x75: "uuid-cid",
};

const DIGEST_SPECS: Readonly<
  Record<
    number,
    {
      readonly algorithm: "sha256" | "sha384" | "sha512";
      readonly bytes: number;
    }
  >
> = {
  0x10: { algorithm: "sha256", bytes: 32 },
  0x11: { algorithm: "sha384", bytes: 48 },
  0x12: { algorithm: "sha512", bytes: 64 },
};

const KEYHASH_BYTES: ReadonlySet<number> = new Set(
  Object.values(DIGEST_SPECS).map(({ bytes }) => bytes),
);

const SIGNATURE_TYPES: Readonly<Record<number, string>> = {
  0x20: "rsa2048-pss",
  0x21: "ecdsa224",
  0x22: "ecdsa-sig",
  0x23: "rsa3072-pss",
  0x24: "ed25519",
};

const ENCRYPTION_TLV_TYPES: Readonly<Record<number, string>> = {
  0x30: "enc-rsa2048",
  0x31: "enc-kw",
  0x32: "enc-ec256",
  0x33: "enc-x25519",
  0x34: "enc-x25519-sha512",
};

export const MCUBOOT_ENCRYPTION_TLV_TYPE_COUNT =
  Object.keys(ENCRYPTION_TLV_TYPES).length;

export interface McubootVersion {
  readonly major: number;
  readonly minor: number;
  readonly revision: number;
  readonly buildNum: number;
  readonly text: string;
}

export interface McubootHeaderFields {
  readonly magic: typeof MCUBOOT_MAGIC;
  readonly loadAddress: number;
  readonly headerSize: number;
  readonly protectedTlvSize: number;
  readonly imageSize: number;
  readonly flags: number;
  readonly flagNames: readonly McubootFlagName[];
  readonly unknownFlags: number;
  readonly encryptedFlag: boolean;
  readonly compressedFlag: boolean;
  readonly version: McubootVersion;
  readonly pad1: number;
}

export interface McubootTlvRecordSummary {
  readonly area: "protected" | "unprotected";
  readonly index: number;
  readonly type: number;
  readonly type_name: string | null;
  readonly offset: number;
  readonly length: number;
}

export interface McubootDeclaredDigest {
  readonly area: "protected" | "unprotected";
  readonly algorithm: "sha256" | "sha384" | "sha512";
  readonly declared: Buffer;
}

export interface McubootSignatureRecord {
  readonly area: "protected" | "unprotected";
  readonly type: number;
  readonly algorithm: string;
  readonly length: number;
  readonly keyhash: string | null;
}

export interface McubootDependencyRecord {
  readonly image_id: number;
  readonly major: number;
  readonly minor: number;
  readonly revision: number;
  readonly build_num: number;
  readonly version_text: string;
}

export interface ParsedMcubootTlvArea {
  readonly area: "protected" | "unprotected";
  readonly magic: number;
  readonly totalBytes: number;
  readonly records: readonly McubootTlvRecordSummary[];
  readonly digests: readonly McubootDeclaredDigest[];
  readonly signatures: readonly McubootSignatureRecord[];
  readonly dependencies: readonly McubootDependencyRecord[];
  readonly dependencyPaddingNonzeroBytes: number;
  readonly firstDependencyPaddingOffset: number | null;
  readonly securityCounter: number | null;
  readonly encryptionTlvs: readonly string[];
}

export type McubootParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"truncated">;

const parseVersion = (reader: BinaryReader, offset: number): McubootVersion => {
  const major = reader.u8(offset);
  const minor = reader.u8(offset + 1);
  const revision = reader.u16(offset + 2);
  const buildNum = reader.u32(offset + 4);
  return {
    major,
    minor,
    revision,
    buildNum,
    text: `${String(major)}.${String(minor)}.${String(revision)}+${String(buildNum)}`,
  };
};

export const recognizeMcubootPrefix = (
  prefix: Uint8Array,
): "mcuboot" | "mcuboot-v1" | undefined => {
  if (prefix.length < 4) return undefined;
  const magic =
    ((prefix[0] ?? 0) |
      ((prefix[1] ?? 0) << 8) |
      ((prefix[2] ?? 0) << 16) |
      ((prefix[3] ?? 0) << 24)) >>>
    0;
  if (magic === MCUBOOT_MAGIC) return "mcuboot";
  if (magic === MCUBOOT_LEGACY_V1_MAGIC) return "mcuboot-v1";
  return undefined;
};

export const parseMcubootHeader = (
  bytes: Uint8Array,
): Result<McubootHeaderFields, McubootParseError> => {
  if (bytes.length < MCUBOOT_HEADER_MIN_BYTES)
    return err(
      truncatedInput(
        "mcuboot",
        `MCUboot header is truncated: ${String(bytes.length)} bytes, expected at least ${String(MCUBOOT_HEADER_MIN_BYTES)}`,
        {
          offset: 0,
          field: "image_header",
          extent: {
            availableBytes: bytes.length,
            requiredBytes: MCUBOOT_HEADER_MIN_BYTES,
          },
        },
      ),
    );
  const reader = new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, MCUBOOT_HEADER_MIN_BYTES),
    true,
    "mcuboot",
  );
  const magic = reader.u32(0);
  if (magic !== MCUBOOT_MAGIC)
    return err(
      malformedInput(
        "mcuboot",
        `MCUboot magic mismatch: expected 0x${MCUBOOT_MAGIC.toString(16)}, found 0x${magic.toString(16).padStart(8, "0")}`,
        { offset: 0, field: "ih_magic" },
      ),
    );
  const loadAddress = reader.u32(4);
  const headerSize = reader.u16(8);
  if (headerSize < MCUBOOT_HEADER_MIN_BYTES)
    return err(
      malformedInput(
        "mcuboot",
        `byte offset 8: ih_hdr_size ${String(headerSize)} is smaller than the 32-byte MCUboot image_header`,
        { offset: 8, field: "ih_hdr_size" },
      ),
    );
  const protectedTlvSize = reader.u16(10);
  if (protectedTlvSize !== 0 && protectedTlvSize < MCUBOOT_TLV_INFO_BYTES)
    return err(
      malformedInput(
        "mcuboot",
        `byte offset 10: nonzero ih_protect_tlv_size ${String(protectedTlvSize)} is smaller than the 4-byte image_tlv_info header`,
        { offset: 10, field: "ih_protect_tlv_size" },
      ),
    );
  const imageSize = reader.u32(12);
  const flags = reader.u32(16);
  const unknownFlags = (flags & ~KNOWN_FLAGS_MASK) >>> 0;
  return ok({
    magic,
    loadAddress,
    headerSize,
    protectedTlvSize,
    imageSize,
    flags,
    flagNames: flagNames(flags, FLAG_BITS),
    unknownFlags,
    encryptedFlag: (flags & ENCRYPTED_FLAGS_MASK) !== 0,
    compressedFlag: (flags & COMPRESSED_FLAGS_MASK) !== 0,
    version: parseVersion(reader, 20),
    pad1: reader.u32(28),
  });
};

export const parseMcubootTlvInfo = (
  infoBytes: Uint8Array,
  expectedMagic: typeof MCUBOOT_PROTECTED_TLV_MAGIC | typeof MCUBOOT_TLV_MAGIC,
  baseOffset: number,
): Result<
  { readonly magic: number; readonly totalBytes: number },
  McubootParseError
> => {
  if (infoBytes.length < MCUBOOT_TLV_INFO_BYTES)
    return err(
      truncatedInput(
        "mcuboot",
        `byte offset ${String(baseOffset)}: MCUboot TLV info header is truncated (${String(infoBytes.length)} of 4 bytes)`,
        {
          offset: baseOffset,
          field: "image_tlv_info",
          extent: {
            availableBytes: baseOffset + infoBytes.length,
            requiredBytes: baseOffset + MCUBOOT_TLV_INFO_BYTES,
          },
        },
      ),
    );
  const magic = (infoBytes[0] ?? 0) | ((infoBytes[1] ?? 0) << 8);
  const totalBytes = (infoBytes[2] ?? 0) | ((infoBytes[3] ?? 0) << 8);
  if (magic !== expectedMagic)
    return err(
      malformedInput(
        "mcuboot",
        `byte offset ${String(baseOffset)}: expected TLV info magic 0x${expectedMagic.toString(16)}, found 0x${magic.toString(16).padStart(4, "0")}`,
        { offset: baseOffset, field: "it_magic" },
      ),
    );
  if (totalBytes < MCUBOOT_TLV_INFO_BYTES)
    return err(
      malformedInput(
        "mcuboot",
        `byte offset ${String(baseOffset + 2)}: it_tlv_tot ${String(totalBytes)} is smaller than the 4-byte TLV info header`,
        { offset: baseOffset + 2, field: "it_tlv_tot" },
      ),
    );
  return ok({ magic, totalBytes });
};

const scanDependencyPadding = (
  reader: BinaryReader,
  valueOffset: number,
  baseOffset: number,
): { readonly nonzeroBytes: number; readonly firstOffset: number | null } => {
  let nonzeroBytes = 0;
  let firstOffset: number | null = null;
  for (let padIndex = 1; padIndex < 4; padIndex += 1) {
    if (reader.u8(valueOffset + padIndex) === 0) continue;
    nonzeroBytes += 1;
    firstOffset ??= baseOffset + valueOffset + padIndex;
  }
  return { nonzeroBytes, firstOffset };
};

export const parseMcubootTlvArea = (
  block: Uint8Array,
  area: "protected" | "unprotected",
  baseOffset: number,
): Result<ParsedMcubootTlvArea, McubootParseError> => {
  const expectedMagic =
    area === "protected" ? MCUBOOT_PROTECTED_TLV_MAGIC : MCUBOOT_TLV_MAGIC;
  const info = parseMcubootTlvInfo(block, expectedMagic, baseOffset);
  if (!info.ok) return info;
  const { magic, totalBytes } = info.value;
  if (block.length < totalBytes)
    return err(
      truncatedInput(
        "mcuboot",
        `byte offset ${String(baseOffset)}: ${area} TLV area declares ${String(totalBytes)} bytes, but only ${String(block.length)} bytes remain`,
        {
          offset: baseOffset,
          field: `${area}_tlv`,
          extent: {
            availableBytes: baseOffset + block.length,
            requiredBytes: baseOffset + totalBytes,
          },
        },
      ),
    );
  const reader = new BinaryReader(
    Buffer.from(block.buffer, block.byteOffset, totalBytes),
    true,
    "mcuboot",
  );
  const records: McubootTlvRecordSummary[] = [];
  const digests: McubootDeclaredDigest[] = [];
  const signatures: McubootSignatureRecord[] = [];
  const dependencies: McubootDependencyRecord[] = [];
  let dependencyPaddingNonzeroBytes = 0;
  let firstDependencyPaddingOffset: number | null = null;
  const encryptionTlvs: string[] = [];
  let securityCounter: number | null = null;
  let pendingKeyhash: string | null = null;
  let cursor = MCUBOOT_TLV_INFO_BYTES;
  let index = 0;
  while (cursor < totalBytes) {
    const entryOffset = baseOffset + cursor;
    if (cursor + MCUBOOT_TLV_RECORD_HEADER_BYTES > totalBytes)
      return err(
        malformedInput(
          "mcuboot",
          `byte offset ${String(entryOffset)}: ${area} TLV entry ${String(index)} header overruns the ${String(totalBytes)}-byte TLV area`,
          { offset: entryOffset, field: "image_tlv_entry" },
        ),
      );
    const type = reader.u16(cursor);
    const length = reader.u16(cursor + 2);
    const valueOffset = cursor + MCUBOOT_TLV_RECORD_HEADER_BYTES;
    if (valueOffset + length > totalBytes)
      return err(
        malformedInput(
          "mcuboot",
          `byte offset ${String(entryOffset)}: ${area} TLV entry ${String(index)} (type 0x${type.toString(16)}) declares ${String(length)} bytes past the ${String(totalBytes)}-byte TLV area`,
          { offset: entryOffset, field: "it_len" },
        ),
      );
    const value = reader.bytes.subarray(valueOffset, valueOffset + length);
    const encryptionTlvName = ENCRYPTION_TLV_TYPES[type];
    records.push({
      area,
      index,
      type,
      type_name: encryptionTlvName ?? TLV_TYPE_NAMES[type] ?? null,
      offset: entryOffset,
      length,
    });
    const digestSpec = DIGEST_SPECS[type];
    if (digestSpec !== undefined) {
      pendingKeyhash = null;
      if (length !== digestSpec.bytes)
        return err(
          malformedInput(
            "mcuboot",
            `byte offset ${String(entryOffset)}: ${digestSpec.algorithm} TLV declares ${String(length)} bytes, expected ${String(digestSpec.bytes)}`,
            { offset: entryOffset, field: digestSpec.algorithm },
          ),
        );
      digests.push({
        area,
        algorithm: digestSpec.algorithm,
        declared: Buffer.from(value),
      });
    } else if (type === 0x01) {
      if (!KEYHASH_BYTES.has(length))
        return err(
          malformedInput(
            "mcuboot",
            `byte offset ${String(entryOffset)}: keyhash TLV declares ${String(length)} bytes, expected 32, 48 or 64`,
            { offset: entryOffset, field: "keyhash" },
          ),
        );
      pendingKeyhash = Buffer.from(value).toString("hex");
    } else if (SIGNATURE_TYPES[type] !== undefined) {
      signatures.push({
        area,
        type,
        algorithm: SIGNATURE_TYPES[type],
        length,
        keyhash: pendingKeyhash,
      });
      pendingKeyhash = null;
    } else {
      pendingKeyhash = null;
      if (encryptionTlvName !== undefined) {
        encryptionTlvs.push(encryptionTlvName);
      } else if (type === 0x40) {
        if (length !== 12)
          return err(
            malformedInput(
              "mcuboot",
              `byte offset ${String(entryOffset)}: dependency TLV declares ${String(length)} bytes, expected 12`,
              { offset: entryOffset, field: "dependency" },
            ),
          );
        const depPad = scanDependencyPadding(reader, valueOffset, baseOffset);
        dependencyPaddingNonzeroBytes += depPad.nonzeroBytes;
        firstDependencyPaddingOffset ??= depPad.firstOffset;
        const depVersion = parseVersion(reader, valueOffset + 4);
        dependencies.push({
          image_id: reader.u8(valueOffset),
          major: depVersion.major,
          minor: depVersion.minor,
          revision: depVersion.revision,
          build_num: depVersion.buildNum,
          version_text: depVersion.text,
        });
      } else if (type === 0x50) {
        if (length !== 4)
          return err(
            malformedInput(
              "mcuboot",
              `byte offset ${String(entryOffset)}: sec-cnt TLV declares ${String(length)} bytes, expected 4`,
              { offset: entryOffset, field: "sec-cnt" },
            ),
          );
        if (securityCounter === null) securityCounter = reader.u32(valueOffset);
      }
    }
    cursor = valueOffset + length;
    index += 1;
  }
  return ok({
    area,
    magic,
    totalBytes,
    records,
    digests,
    signatures,
    dependencies,
    dependencyPaddingNonzeroBytes,
    firstDependencyPaddingOffset,
    securityCounter,
    encryptionTlvs,
  });
};
