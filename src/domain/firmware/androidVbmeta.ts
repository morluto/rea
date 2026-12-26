import { constants as bufferConstants } from "node:buffer";

import { flagNames as knownFlagNames } from "../../kernel/flagNames.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import type {
  AndroidVbmetaDescriptor,
  AndroidVbmetaMetadata,
} from "../formatMetadata/androidAndSystemMetadata.js";
import {
  DEFAULT_ANDROID_VBMETA_READER_LIMITS,
  type AndroidVbmetaReaderLimits,
} from "../artifactReaderLimits.js";
import { BinaryReader } from "../binaryContainer.js";
import { boundedList, describeBoundedList } from "../boundedList.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  truncatedInput,
  type LimitRef,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { unaccountedBytes } from "../unaccountedBytes.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

export const AVB_MAGIC = "AVB0";
const AVB_MAGIC_BYTES = Buffer.from(AVB_MAGIC);
export const AVB_HEADER_SIZE = 256;
const AVB_RELEASE_STRING_SIZE = 48;
const AVB_BLOCK_ALIGNMENT = 64;
const AVB_DESCRIPTOR_ALIGNMENT = 8;

export const AVB_UNKNOWN_TAGS_NAMED = 8;
const AVB_SUPPORTED_MAJOR = 1;

export const AVB_ALGORITHM = {
  NONE: 0,
  SHA256_RSA2048: 1,
  SHA256_RSA4096: 2,
  SHA256_RSA8192: 3,
  SHA512_RSA2048: 4,
  SHA512_RSA4096: 5,
  SHA512_RSA8192: 6,
} as const;

const ALGORITHM_NAMES = [
  "NONE",
  "SHA256_RSA2048",
  "SHA256_RSA4096",
  "SHA256_RSA8192",
  "SHA512_RSA2048",
  "SHA512_RSA4096",
  "SHA512_RSA8192",
] as const;

export const AVB_HEADER_FLAG = {
  HASHTREE_DISABLED: 0x1,
  VERIFICATION_DISABLED: 0x2,
} as const;

export const AVB_HASHTREE_FLAG = {
  DO_NOT_USE_AB: 0x1,
  CHECK_AT_MOST_ONCE: 0x2,
} as const;

export const AVB_HASH_FLAG = {
  DO_NOT_USE_AB: 0x1,
} as const;

export const AVB_CHAIN_PARTITION_FLAG = {
  DO_NOT_USE_AB: 0x1,
} as const;

export const AVB_KERNEL_CMDLINE_FLAG = {
  USE_ONLY_IF_HASHTREE_NOT_DISABLED: 0x1,
  USE_ONLY_IF_HASHTREE_DISABLED: 0x2,
} as const;

export const AVB_DESCRIPTOR_TAG = {
  PROPERTY: 0,
  HASHTREE: 1,
  HASH: 2,
  KERNEL_CMDLINE: 3,
  CHAIN_PARTITION: 4,
} as const;

const HEADER_FLAGS: readonly (readonly [number, string])[] = [
  [AVB_HEADER_FLAG.HASHTREE_DISABLED, "HASHTREE_DISABLED"],
  [AVB_HEADER_FLAG.VERIFICATION_DISABLED, "VERIFICATION_DISABLED"],
];
const HASHTREE_FLAGS: readonly (readonly [number, string])[] = [
  [AVB_HASHTREE_FLAG.DO_NOT_USE_AB, "DO_NOT_USE_AB"],
  [AVB_HASHTREE_FLAG.CHECK_AT_MOST_ONCE, "CHECK_AT_MOST_ONCE"],
];
const HASH_FLAGS: readonly (readonly [number, string])[] = [
  [AVB_HASH_FLAG.DO_NOT_USE_AB, "DO_NOT_USE_AB"],
];
const CHAIN_FLAGS: readonly (readonly [number, string])[] = [
  [AVB_CHAIN_PARTITION_FLAG.DO_NOT_USE_AB, "DO_NOT_USE_AB"],
];
const CMDLINE_FLAGS: readonly (readonly [number, string])[] = [
  [
    AVB_KERNEL_CMDLINE_FLAG.USE_ONLY_IF_HASHTREE_NOT_DISABLED,
    "USE_ONLY_IF_HASHTREE_NOT_DISABLED",
  ],
  [
    AVB_KERNEL_CMDLINE_FLAG.USE_ONLY_IF_HASHTREE_DISABLED,
    "USE_ONLY_IF_HASHTREE_DISABLED",
  ],
];

const FORMAT = "android-vbmeta";

export interface AndroidVbmetaLimitSetting {
  readonly setting: keyof AndroidVbmetaReaderLimits;
  readonly unit: "bytes" | "count";
}

const AUTHENTICATION_BLOCK_LIMIT = "Android vbmeta authentication block";
const AUXILIARY_BLOCK_LIMIT = "Android vbmeta auxiliary block";
const DESCRIPTOR_BYTES_LIMIT = "Android vbmeta descriptor bytes";
const DESCRIPTOR_COUNT_LIMIT = "Android vbmeta descriptor count";
const HEX_FIELD_LIMIT = "Android vbmeta hex field bytes";

export const androidVbmetaHostBounds = {
  maxStringLength: bufferConstants.MAX_STRING_LENGTH,
};

export const ANDROID_VBMETA_LIMIT_SETTINGS: ReadonlyMap<
  string,
  AndroidVbmetaLimitSetting
> = new Map<string, AndroidVbmetaLimitSetting>([
  [
    AUTHENTICATION_BLOCK_LIMIT,
    { setting: "authentication_block_bytes", unit: "bytes" },
  ],
  [AUXILIARY_BLOCK_LIMIT, { setting: "auxiliary_block_bytes", unit: "bytes" }],
  [DESCRIPTOR_BYTES_LIMIT, { setting: "descriptor_bytes", unit: "bytes" }],
  [DESCRIPTOR_COUNT_LIMIT, { setting: "descriptor_count", unit: "count" }],
]);

export const ANDROID_VBMETA_LIMITATIONS = {
  unverified:
    "Signatures, hashes, and hashtree digests are recorded and not verified.",
  untrusted:
    "Release strings, property values, kernel command lines, and partition names are target-derived and untrusted.",
} as const;

export type AndroidVbmetaParseError = ParseFailureError;

export type AndroidVbmetaChild = {
  readonly offset: number;
  readonly size: number;
} & (
  | {
      readonly path:
        | "authentication_block"
        | "public_key"
        | "public_key_metadata";
      readonly role:
        | "authentication-block"
        | "public-key"
        | "public-key-metadata";
    }
  | {
      readonly path: string;
      readonly role: "descriptor";
      readonly index: number;
      readonly descriptor: AndroidVbmetaDescriptor;
    }
);

export interface AndroidVbmetaImage {
  readonly metadata: Omit<AndroidVbmetaMetadata, "kind">;
  readonly layoutSupported: boolean;
  readonly authenticationAccounted: boolean;
  readonly auxiliaryAccounted: boolean;
  readonly children: readonly AndroidVbmetaChild[];
  readonly limitations: readonly string[];
  readonly imageSize: number;
}

export const hasAndroidVbmetaMagic = (
  prefix: Buffer,
  fileSize: number,
): boolean =>
  prefix.length >= AVB_MAGIC_BYTES.length
    ? prefix.subarray(0, AVB_MAGIC_BYTES.length).equals(AVB_MAGIC_BYTES)
    : prefix.length > 0 &&
      prefix.length === fileSize &&
      AVB_MAGIC_BYTES.subarray(0, prefix.length).equals(prefix);

const caught = <T>(read: () => T): Result<T, AndroidVbmetaParseError> => {
  try {
    return ok(read());
  } catch (cause) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    return err(cause);
  }
};

const malformed = (detail: string, field?: string, offset?: number): never => {
  throw malformedInput(FORMAT, detail, {
    ...(field === undefined ? {} : { field }),
    ...(offset === undefined ? {} : { offset }),
  });
};

const truncated = (
  detail: string,
  field: string,
  offset: number,
  availableBytes: number,
  requiredBytes: number,
): never => {
  throw truncatedInput(FORMAT, detail, {
    field,
    offset,
    extent: { availableBytes, requiredBytes },
  });
};

const capacity = (
  detail: string,
  limit: LimitRef,
  field: string,
  offset: number,
): never => {
  throw decodeLimit(FORMAT, detail, limit, { field, offset });
};

const requireFileSize = (fileSize: number): void => {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0)
    malformed("file size is not a safe nonnegative integer", "file_size");
};

const readers = new WeakMap<Buffer, BinaryReader>();

const readerFor = (bytes: Buffer): BinaryReader => {
  let reader = readers.get(bytes);
  if (reader === undefined) {
    reader = new BinaryReader(bytes, false, FORMAT);
    readers.set(bytes, reader);
  }
  return reader;
};

const u32 = (bytes: Buffer, offset: number): number =>
  readerFor(bytes).u32(offset);

const u64 = (bytes: Buffer, offset: number): bigint =>
  readerFor(bytes).word(offset, 64);

const requireAdmitted = (
  value: number,
  offset: number,
  field: string,
  maximum: number,
  name: string,
): void => {
  if (value > maximum)
    capacity(
      `${field} of ${String(value)} bytes exceeds the selected ${String(maximum)}-byte admission`,
      { name, maximum, required: BigInt(value) },
      field,
      offset,
    );
};

const u64Decimal = (bytes: Buffer, offset: number): string =>
  u64(bytes, offset).toString();

const u64Safe = (
  bytes: Buffer,
  offset: number,
  field: string,
  carrierBase = 0,
): number => {
  const value = u64(bytes, offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    malformed(`${field} exceeds a safe integer`, field, carrierBase + offset);
  return Number(value);
};

const rangeInside = (
  start: number,
  size: number,
  block: number,
  field: string,
  offsetField: number,
): void => {
  if (start > block || size > block - start)
    malformed(
      `${field} extends past its block`,
      field,
      start > block ? offsetField : offsetField + 8,
    );
};

const requireBlockAligned = (size: number, field: string): void => {
  if (size % AVB_BLOCK_ALIGNMENT !== 0)
    malformed(`${field} size ${String(size)} is not a multiple of 64`, field);
};

const flagNames = (
  flags: number,
  table: readonly (readonly [number, string])[],
): string[] => {
  const names = knownFlagNames(flags, table);
  const known = table.reduce((mask, [bit]) => mask | bit, 0);
  const unknown = (flags & ~known) >>> 0;
  if (unknown !== 0) names.push(`0x${unknown.toString(16)}`);
  return names;
};

const hexField = (bytes: Buffer, field: string, at: number): string => {
  const maximum = Math.floor(androidVbmetaHostBounds.maxStringLength / 2);
  if (bytes.length > maximum)
    capacity(
      `${field} of ${String(bytes.length)} bytes exceeds the ${String(maximum)}-byte host string bound for hex encoding`,
      { name: HEX_FIELD_LIMIT, maximum, required: bytes.length },
      field,
      at,
    );
  return bytes.toString("hex");
};

const textField = (
  bytes: Buffer,
  field: string,
  at: number,
): { readonly text: string | null; readonly hex: string } => {
  const hex = hexField(bytes, field, at);
  return { text: decodeUtf8PreservingBomOrNull(bytes), hex };
};

const cStringField = (
  field: Buffer,
  name: string,
  at: number,
): { readonly text: string | null; readonly hex: string } => {
  const nul = field.indexOf(0);
  if (nul === -1) malformed(`${name} is not NUL-terminated`, name, at);
  return {
    text: decodeUtf8PreservingBomOrNull(field.subarray(0, nul)),
    hex: hexField(field, name, at),
  };
};

const nonzero = (bytes: Buffer): boolean => bytes.some((byte) => byte !== 0);

interface HeaderFields {
  readonly major: number;
  readonly minor: number;
  readonly authenticationSize: number;
  readonly auxiliarySize: number;
  readonly algorithmType: number;
  readonly hashOffset: number;
  readonly hashSize: number;
  readonly signatureOffset: number;
  readonly signatureSize: number;
  readonly publicKeyOffset: number;
  readonly publicKeySize: number;
  readonly publicKeyMetadataOffset: number;
  readonly publicKeyMetadataSize: number;
  readonly descriptorsOffset: number;
  readonly descriptorsSize: number;
  readonly rollbackIndex: string;
  readonly flags: number;
  readonly rollbackIndexLocation: number;
  readonly release: { readonly text: string | null; readonly hex: string };
  readonly imageSize: number;
  readonly reservedNonZero: boolean;
}

export const androidVbmetaImageExtent = (
  bytes: Buffer,
  fileSize: number,
  limits: AndroidVbmetaReaderLimits = DEFAULT_ANDROID_VBMETA_READER_LIMITS,
): Result<HeaderFields, AndroidVbmetaParseError> =>
  caught(() => {
    requireFileSize(fileSize);
    if (bytes.length < AVB_HEADER_SIZE)
      truncated(
        `header is truncated: ${String(bytes.length)} bytes available, 256 required`,
        "header",
        0,
        bytes.length,
        AVB_HEADER_SIZE,
      );
    if (!hasAndroidVbmetaMagic(bytes, fileSize))
      malformed("magic is not AVB0", "magic", 0);
    const authenticationSize = u64Safe(bytes, 12, "authentication block");
    const auxiliarySize = u64Safe(bytes, 20, "auxiliary block");
    requireBlockAligned(authenticationSize, "authentication block");
    requireBlockAligned(auxiliarySize, "auxiliary block");
    const hashOffset = u64Safe(bytes, 32, "hash offset");
    const hashSize = u64Safe(bytes, 40, "hash size");
    const signatureOffset = u64Safe(bytes, 48, "signature offset");
    const signatureSize = u64Safe(bytes, 56, "signature size");
    const publicKeyOffset = u64Safe(bytes, 64, "public key offset");
    const publicKeySize = u64Safe(bytes, 72, "public key size");
    const publicKeyMetadataOffset = u64Safe(
      bytes,
      80,
      "public key metadata offset",
    );
    const publicKeyMetadataSize = u64Safe(
      bytes,
      88,
      "public key metadata size",
    );
    const descriptorsOffset = u64Safe(bytes, 96, "descriptors offset");
    const descriptorsSize = u64Safe(bytes, 104, "descriptor bytes");
    rangeInside(hashOffset, hashSize, authenticationSize, "hash", 32);
    rangeInside(
      signatureOffset,
      signatureSize,
      authenticationSize,
      "signature",
      48,
    );
    rangeInside(
      publicKeyOffset,
      publicKeySize,
      auxiliarySize,
      "public key",
      64,
    );
    rangeInside(
      publicKeyMetadataOffset,
      publicKeyMetadataSize,
      auxiliarySize,
      "public key metadata",
      80,
    );
    rangeInside(
      descriptorsOffset,
      descriptorsSize,
      auxiliarySize,
      "descriptors",
      96,
    );
    const declaredEnd =
      BigInt(AVB_HEADER_SIZE) +
      BigInt(authenticationSize) +
      BigInt(auxiliarySize);
    if (declaredEnd > BigInt(Number.MAX_SAFE_INTEGER))
      malformed(
        "the authentication and auxiliary blocks together exceed a safe integer",
        "authentication block",
        12,
      );
    const imageSize = Number(declaredEnd);
    if (imageSize > fileSize)
      truncated(
        `image is truncated: vbmeta ends at byte ${String(imageSize)} but the file is ${String(fileSize)} bytes`,
        "image",
        AVB_HEADER_SIZE,
        Math.max(0, fileSize - AVB_HEADER_SIZE),
        imageSize - AVB_HEADER_SIZE,
      );
    requireAdmitted(
      authenticationSize,
      12,
      "authentication block",
      limits.authentication_block_bytes,
      AUTHENTICATION_BLOCK_LIMIT,
    );
    requireAdmitted(
      auxiliarySize,
      20,
      "auxiliary block",
      limits.auxiliary_block_bytes,
      AUXILIARY_BLOCK_LIMIT,
    );
    requireAdmitted(
      descriptorsSize,
      104,
      "descriptor bytes",
      limits.descriptor_bytes,
      DESCRIPTOR_BYTES_LIMIT,
    );
    const releaseEnd = 128 + AVB_RELEASE_STRING_SIZE - 1;
    if (bytes[releaseEnd] !== 0)
      malformed(
        "release string is not NUL-terminated in its final byte",
        "release string",
        releaseEnd,
      );
    const release = cStringField(
      bytes.subarray(128, 128 + AVB_RELEASE_STRING_SIZE),
      "release string",
      128,
    );
    return {
      major: u32(bytes, 4),
      minor: u32(bytes, 8),
      authenticationSize,
      auxiliarySize,
      algorithmType: u32(bytes, 28),
      hashOffset,
      hashSize,
      signatureOffset,
      signatureSize,
      publicKeyOffset,
      publicKeySize,
      publicKeyMetadataOffset,
      publicKeyMetadataSize,
      descriptorsOffset,
      descriptorsSize,
      rollbackIndex: u64Decimal(bytes, 112),
      flags: u32(bytes, 120),
      rollbackIndexLocation: u32(bytes, 124),
      release,
      imageSize,
      reservedNonZero: nonzero(bytes.subarray(176, AVB_HEADER_SIZE)),
    };
  });

const requireBody = (
  body: Buffer,
  fixed: number,
  field: string,
  at: number,
): void => {
  if (body.length < fixed)
    malformed(
      `${field} descriptor is shorter than its fixed header`,
      field,
      at,
    );
};

interface DeclaredLength {
  readonly length: number;
  readonly field: string;
  readonly bodyOffset: number;
}

const tailParts = (
  body: Buffer,
  fixed: number,
  lengths: readonly DeclaredLength[],
  descriptor: string,
  at: number,
): Buffer[] => {
  let cursor = fixed;
  const parts: Buffer[] = [];
  for (const { length, field, bodyOffset } of lengths) {
    if (cursor > body.length || length > body.length - cursor)
      malformed(
        `${descriptor} descriptor ${field} extends past the descriptor`,
        field,
        at + 16 + bodyOffset,
      );
    parts.push(body.subarray(cursor, cursor + length));
    cursor += length;
  }
  if (body.length - cursor >= AVB_DESCRIPTOR_ALIGNMENT)
    malformed(
      `${descriptor} descriptor padding is not smaller than 8 bytes`,
      "num_bytes_following",
      at + 8,
    );
  return parts;
};

const partitionName = (
  bytes: Buffer,
  at: number,
): { readonly text: string | null; readonly hex: string } =>
  textField(bytes, "partition name", at);

const parseProperty = (body: Buffer, at: number): AndroidVbmetaDescriptor => {
  requireBody(body, 16, "property", at);
  const keyLength = u64Safe(body, 0, "property key length", at + 16);
  const valueLength = u64Safe(body, 8, "property value length", at + 16);
  const keyStart = 16;
  if (keyLength > body.length - keyStart)
    malformed("property key extends past the descriptor", "property", at + 16);
  const keyNul = keyStart + keyLength;
  if (keyNul >= body.length || body[keyNul] !== 0)
    malformed(
      "property key is not NUL-terminated",
      "property",
      at + 16 + keyNul,
    );
  const valueStart = keyNul + 1;
  if (valueLength > body.length - valueStart)
    malformed(
      "property value extends past the descriptor",
      "property",
      at + 24,
    );
  const valueNul = valueStart + valueLength;
  if (valueNul >= body.length || body[valueNul] !== 0)
    malformed(
      "property value is not NUL-terminated",
      "property",
      at + 16 + valueNul,
    );
  if (body.length - (valueNul + 1) >= AVB_DESCRIPTOR_ALIGNMENT)
    malformed(
      "property descriptor padding is not smaller than 8 bytes",
      "property",
      at,
    );
  const key = textField(body.subarray(keyStart, keyNul), "property key", at);
  const value = textField(
    body.subarray(valueStart, valueNul),
    "property value",
    at,
  );
  return {
    tag: AVB_DESCRIPTOR_TAG.PROPERTY,
    tag_name: "PROPERTY",
    offset: at,
    num_bytes_following: body.length,
    key: key.text,
    key_bytes_hex: key.hex,
    value: value.text,
    value_bytes_hex: value.hex,
  };
};

const parseHashDescriptor = (
  body: Buffer,
  at: number,
  kind: "hash" | "hashtree",
): {
  readonly descriptor: AndroidVbmetaDescriptor;
  readonly reservedNonZero: boolean;
} => {
  const algorithmOffset = kind === "hash" ? 8 : 56;
  const lengthsOffset = algorithmOffset + 32;
  const flagsOffset = lengthsOffset + 12;
  const reservedOffset = flagsOffset + 4;
  const tailOffset = reservedOffset + 60;
  requireBody(body, tailOffset, kind, at);
  const lengthFields = [
    "partition name length",
    "salt length",
    kind === "hash" ? "digest length" : "root digest length",
  ];
  const [name, salt, digest] = tailParts(
    body,
    tailOffset,
    lengthFields.map((field, index) => {
      const bodyOffset = lengthsOffset + index * 4;
      return { length: u32(body, bodyOffset), field, bodyOffset };
    }),
    kind,
    at,
  );
  const algorithm = cStringField(
    body.subarray(algorithmOffset, lengthsOffset),
    "hash algorithm",
    at + 16 + algorithmOffset,
  );
  const partition = partitionName(name!, at);
  const identity = {
    offset: at,
    num_bytes_following: body.length,
    partition_name: partition.text,
    partition_name_bytes_hex: partition.hex,
  };
  const hash = {
    hash_algorithm: algorithm.text,
    hash_algorithm_bytes_hex: algorithm.hex,
    salt_hex: hexField(salt!, "salt", at),
  };
  const digestHex = hexField(digest!, "digest", at);
  const flags = u32(body, flagsOffset);
  const flagFields = {
    flags,
    flag_names: flagNames(flags, kind === "hash" ? HASH_FLAGS : HASHTREE_FLAGS),
  };
  const descriptor: AndroidVbmetaDescriptor =
    kind === "hash"
      ? {
          tag: AVB_DESCRIPTOR_TAG.HASH,
          tag_name: "HASH",
          ...identity,
          image_size: u64Decimal(body, 0),
          ...hash,
          digest_hex: digestHex,
          ...flagFields,
        }
      : {
          tag: AVB_DESCRIPTOR_TAG.HASHTREE,
          tag_name: "HASHTREE",
          ...identity,
          dm_verity_version: u32(body, 0),
          image_size: u64Decimal(body, 4),
          tree_offset: u64Decimal(body, 12),
          tree_size: u64Decimal(body, 20),
          data_block_size: u32(body, 28),
          hash_block_size: u32(body, 32),
          fec_num_roots: u32(body, 36),
          fec_offset: u64Decimal(body, 40),
          fec_size: u64Decimal(body, 48),
          ...hash,
          root_digest_hex: digestHex,
          ...flagFields,
        };
  return {
    descriptor,
    reservedNonZero: nonzero(body.subarray(reservedOffset, tailOffset)),
  };
};

const parseCmdline = (body: Buffer, at: number): AndroidVbmetaDescriptor => {
  requireBody(body, 8, "kernel cmdline", at);
  const flags = u32(body, 0);
  const length = u32(body, 4);
  const [cmdline] = tailParts(
    body,
    8,
    [{ length, field: "kernel cmdline length", bodyOffset: 4 }],
    "kernel cmdline",
    at,
  );
  const text = textField(cmdline!, "kernel cmdline", at);
  return {
    tag: AVB_DESCRIPTOR_TAG.KERNEL_CMDLINE,
    tag_name: "KERNEL_CMDLINE",
    offset: at,
    num_bytes_following: body.length,
    flags,
    flag_names: flagNames(flags, CMDLINE_FLAGS),
    cmdline: text.text,
    cmdline_bytes_hex: text.hex,
  };
};

const parseChain = (
  body: Buffer,
  at: number,
): {
  readonly descriptor: AndroidVbmetaDescriptor;
  readonly reserved: Buffer;
} => {
  requireBody(body, 76, "chain partition", at);
  const rollbackIndexLocation = u32(body, 0);
  if (rollbackIndexLocation < 1)
    malformed(
      "chain partition rollback index location is 0; libavb requires at least 1",
      "rollback index location",
      at + 16,
    );
  const nameLength = u32(body, 4);
  const keyLength = u32(body, 8);
  const [name, key] = tailParts(
    body,
    76,
    [
      { length: nameLength, field: "partition name length", bodyOffset: 4 },
      { length: keyLength, field: "public key length", bodyOffset: 8 },
    ],
    "chain partition",
    at,
  );
  const partition = partitionName(name!, at);
  const flags = u32(body, 12);
  return {
    reserved: body.subarray(16, 76),
    descriptor: {
      tag: AVB_DESCRIPTOR_TAG.CHAIN_PARTITION,
      tag_name: "CHAIN_PARTITION",
      offset: at,
      num_bytes_following: body.length,
      rollback_index_location: rollbackIndexLocation,
      partition_name: partition.text,
      partition_name_bytes_hex: partition.hex,
      public_key_size: keyLength,
      public_key_sha256: sha256Hex(key!),
      flags,
      flag_names: flagNames(flags, CHAIN_FLAGS),
    },
  };
};

const parseDescriptor = (
  tag: bigint,
  body: Buffer,
  at: number,
): {
  readonly descriptor: AndroidVbmetaDescriptor;
  readonly reservedNonZero: boolean;
} => {
  if (tag === BigInt(AVB_DESCRIPTOR_TAG.PROPERTY))
    return { descriptor: parseProperty(body, at), reservedNonZero: false };
  if (tag === BigInt(AVB_DESCRIPTOR_TAG.HASHTREE))
    return parseHashDescriptor(body, at, "hashtree");
  if (tag === BigInt(AVB_DESCRIPTOR_TAG.HASH))
    return parseHashDescriptor(body, at, "hash");
  if (tag === BigInt(AVB_DESCRIPTOR_TAG.KERNEL_CMDLINE))
    return { descriptor: parseCmdline(body, at), reservedNonZero: false };
  if (tag === BigInt(AVB_DESCRIPTOR_TAG.CHAIN_PARTITION)) {
    const parsed = parseChain(body, at);
    return {
      descriptor: parsed.descriptor,
      reservedNonZero: nonzero(parsed.reserved),
    };
  }
  return {
    descriptor: {
      tag: tag.toString(),
      tag_name: "UNKNOWN",
      offset: at,
      num_bytes_following: body.length,
    },
    reservedNonZero: false,
  };
};

const unknownTagsLimitation = (
  count: number,
  tags: ReadonlySet<string>,
): string => {
  const named = describeBoundedList(
    boundedList([...tags], AVB_UNKNOWN_TAGS_NAMED),
    ", ",
  );
  const subject =
    count === 1
      ? "1 descriptor with an unknown AVB tag"
      : `${String(count)} descriptors with unknown AVB tags`;
  return `${subject} (${named}) ${count === 1 ? "is" : "are"} retained with ${count === 1 ? "its" : "their"} tag, size, and file offset.`;
};

export interface AndroidVbmetaDescriptorFailure {
  readonly kind: "malformed" | "truncated";
  readonly detail: string;
  readonly field: string | null;
  readonly offset: number;
  readonly descriptor_offset: number;
  readonly unexamined_bytes: number;
}

const descriptorFailureLimitation = (
  failure: AndroidVbmetaDescriptorFailure,
  decoded: number,
): string =>
  `Descriptor walk stopped at file offset ${String(failure.descriptor_offset)}: ${failure.detail}. ${decoded === 1 ? "The 1 descriptor" : `The ${String(decoded)} descriptors`} before it ${decoded === 1 ? "is" : "are"} decoded; the remaining ${String(failure.unexamined_bytes)} bytes of the descriptor table were not examined.`;

const countDescriptorHeaders = (table: Buffer, start: number): number => {
  let count = 0;
  let cursor = start;
  while (table.length - cursor >= 16) {
    const following = u64(table, cursor + 8);
    if (
      following % BigInt(AVB_DESCRIPTOR_ALIGNMENT) !== 0n ||
      following > BigInt(table.length - cursor - 16)
    )
      break;
    count += 1;
    cursor += 16 + Number(following);
  }
  return count;
};

const descriptorPaddingNonZero = (tag: bigint, body: Buffer): boolean => {
  let consumed: number;
  switch (tag) {
    case BigInt(AVB_DESCRIPTOR_TAG.PROPERTY):
      consumed =
        18 +
        u64Safe(body, 0, "property key length") +
        u64Safe(body, 8, "property value length");
      break;
    case BigInt(AVB_DESCRIPTOR_TAG.HASHTREE):
      consumed = 164 + u32(body, 88) + u32(body, 92) + u32(body, 96);
      break;
    case BigInt(AVB_DESCRIPTOR_TAG.HASH):
      consumed = 116 + u32(body, 40) + u32(body, 44) + u32(body, 48);
      break;
    case BigInt(AVB_DESCRIPTOR_TAG.KERNEL_CMDLINE):
      consumed = 8 + u32(body, 4);
      break;
    case BigInt(AVB_DESCRIPTOR_TAG.CHAIN_PARTITION):
      consumed = 76 + u32(body, 4) + u32(body, 8);
      break;
    default:
      return false;
  }
  return nonzero(body.subarray(consumed));
};

const readDescriptor = (
  table: Buffer,
  cursor: number,
  fileOffset: number,
  descriptorCount: number,
  maxDescriptors: number,
): {
  readonly descriptor: AndroidVbmetaDescriptor;
  readonly reservedNonZero: boolean;
  readonly paddingNonZero: boolean;
  readonly next: number;
} => {
  if (table.length - cursor < 16)
    malformed(
      "descriptor header does not fit in the descriptors block",
      "descriptor",
      fileOffset + cursor,
    );
  const tag = u64(table, cursor);
  const following = u64Safe(table, cursor + 8, "descriptor size", fileOffset);
  if (following % AVB_DESCRIPTOR_ALIGNMENT !== 0)
    malformed(
      `descriptor size ${String(following)} is not a multiple of 8`,
      "num_bytes_following",
      fileOffset + cursor + 8,
    );
  if (following > table.length - cursor - 16)
    malformed(
      "descriptor extends past the descriptors block",
      "descriptor",
      fileOffset + cursor + 8,
    );
  if (descriptorCount >= maxDescriptors)
    capacity(
      `descriptor count exceeds the selected ${String(maxDescriptors)}-descriptor admission`,
      {
        name: DESCRIPTOR_COUNT_LIMIT,
        maximum: maxDescriptors,
        required: descriptorCount + countDescriptorHeaders(table, cursor),
      },
      "descriptors",
      fileOffset + cursor,
    );
  const body = table.subarray(cursor + 16, cursor + 16 + following);
  return {
    ...parseDescriptor(tag, body, fileOffset + cursor),
    paddingNonZero: descriptorPaddingNonZero(tag, body),
    next: cursor + 16 + following,
  };
};

const walkDescriptors = (
  table: Buffer,
  fileOffset: number,
  maxDescriptors: number,
): {
  readonly descriptors: AndroidVbmetaDescriptor[];
  readonly children: AndroidVbmetaChild[];
  readonly limitations: string[];
  readonly failure: AndroidVbmetaDescriptorFailure | null;
} => {
  const descriptors: AndroidVbmetaDescriptor[] = [];
  const children: AndroidVbmetaChild[] = [];
  const limitations: string[] = [];
  const unknownTags = new Set<string>();
  let unknownCount = 0;
  let cursor = 0;
  let reservedNonZero = false;
  let paddingNonZero = false;
  let failure: AndroidVbmetaDescriptorFailure | null = null;
  while (cursor < table.length) {
    const read = caught(() =>
      readDescriptor(
        table,
        cursor,
        fileOffset,
        descriptors.length,
        maxDescriptors,
      ),
    );
    if (!read.ok) {
      const facts = read.error.failure;
      if (facts.kind !== "malformed" && facts.kind !== "truncated")
        throw read.error;
      failure = {
        kind: facts.kind,
        detail: facts.detail,
        field: facts.field ?? null,
        offset: facts.offset ?? fileOffset + cursor,
        descriptor_offset: fileOffset + cursor,
        unexamined_bytes: table.length - cursor,
      };
      break;
    }
    const parsed = read.value;
    const index = descriptors.length;
    const name = parsed.descriptor.tag_name.toLowerCase().replaceAll("_", "-");
    children.push({
      path: `descriptor-${String(index)}-${name}.bin`,
      role: "descriptor",
      offset: parsed.descriptor.offset,
      size: parsed.next - cursor,
      index,
      descriptor: parsed.descriptor,
    });
    if (parsed.descriptor.tag_name === "UNKNOWN") {
      unknownCount += 1;
      unknownTags.add(parsed.descriptor.tag);
    }
    reservedNonZero ||= parsed.reservedNonZero;
    paddingNonZero ||= parsed.paddingNonZero;
    descriptors.push(parsed.descriptor);
    cursor = parsed.next;
  }
  if (failure !== null)
    limitations.push(descriptorFailureLimitation(failure, descriptors.length));
  if (unknownCount > 0)
    limitations.push(unknownTagsLimitation(unknownCount, unknownTags));
  if (reservedNonZero)
    limitations.push("A descriptor reserved field contains non-zero bytes.");
  if (paddingNonZero)
    limitations.push("Descriptor padding contains non-zero bytes.");
  return { descriptors, children, limitations, failure };
};

const blockAccounting = (
  bytes: Buffer,
  blockOffset: number,
  blockSize: number,
  declaredExtents: readonly {
    readonly offset: number;
    readonly size: number;
  }[],
  block: {
    readonly name: "authentication" | "auxiliary";
    readonly gapDetail: string;
  },
): { readonly accounted: boolean; readonly limitations: string[] } => {
  const extents = declaredExtents
    .filter((extent) => extent.size > 0)
    .sort((left, right) => left.offset - right.offset);
  const padding: { offset: number; size: number }[] = [];
  let reach = 0;
  let overlaps = 0;
  let firstOverlap: number | null = null;
  const accountGap = (end: number): void => {
    if (end <= reach) return;
    if (!nonzero(bytes.subarray(blockOffset + reach, blockOffset + end)))
      padding.push({ offset: reach, size: end - reach });
  };
  for (const extent of extents) {
    if (extent.offset < reach) {
      overlaps += 1;
      firstOverlap ??= extent.offset;
    } else accountGap(extent.offset);
    reach = Math.max(reach, extent.offset + extent.size);
  }
  accountGap(blockSize);
  const gap = unaccountedBytes(0, blockSize, [...extents, ...padding]);
  return {
    accounted: gap.firstOffset === null && firstOverlap === null,
    limitations: [
      ...(gap.firstOffset === null
        ? []
        : [
            `${String(gap.bytes)} byte(s) in ${String(gap.ranges)} range(s), the first at file offset ${String(blockOffset + gap.firstOffset)}, inside the vbmeta ${block.name} block ${block.gapDetail}`,
          ]),
      ...(firstOverlap === null
        ? []
        : [
            `${String(overlaps)} declared vbmeta ${block.name} range(s), the first at file offset ${String(blockOffset + firstOverlap)}, overlap bytes already claimed by another declared ${block.name} range.`,
          ]),
    ],
  };
};

export const parseAndroidVbmeta = (
  bytes: Buffer,
  fileSize: number,
  limits: AndroidVbmetaReaderLimits = DEFAULT_ANDROID_VBMETA_READER_LIMITS,
): Result<AndroidVbmetaImage, AndroidVbmetaParseError> =>
  caught(() => {
    const extent = androidVbmetaImageExtent(bytes, fileSize, limits);
    if (!extent.ok) throw extent.error;
    const header = extent.value;
    if (bytes.length < header.imageSize)
      truncated(
        `image is truncated: vbmeta ends at byte ${String(header.imageSize)} but ${String(bytes.length)} bytes were read`,
        "image",
        AVB_HEADER_SIZE,
        bytes.length - AVB_HEADER_SIZE,
        header.imageSize - AVB_HEADER_SIZE,
      );
    const auxiliaryOffset = AVB_HEADER_SIZE + header.authenticationSize;
    const table = bytes.subarray(
      auxiliaryOffset + header.descriptorsOffset,
      auxiliaryOffset + header.descriptorsOffset + header.descriptorsSize,
    );
    const walked = walkDescriptors(
      table,
      auxiliaryOffset + header.descriptorsOffset,
      limits.descriptor_count,
    );
    const publicKey =
      header.publicKeySize === 0
        ? null
        : bytes.subarray(
            auxiliaryOffset + header.publicKeyOffset,
            auxiliaryOffset + header.publicKeyOffset + header.publicKeySize,
          );
    const algorithmName =
      ALGORITHM_NAMES[header.algorithmType] ?? ("UNKNOWN" as const);
    const authentication = blockAccounting(
      bytes,
      AVB_HEADER_SIZE,
      header.authenticationSize,
      [
        { offset: header.hashOffset, size: header.hashSize },
        { offset: header.signatureOffset, size: header.signatureSize },
      ],
      {
        name: "authentication",
        gapDetail:
          "belong to neither the declared hash nor signature range and contain non-NUL data.",
      },
    );
    const auxiliary = blockAccounting(
      bytes,
      auxiliaryOffset,
      header.auxiliarySize,
      [
        { offset: header.publicKeyOffset, size: header.publicKeySize },
        {
          offset: header.publicKeyMetadataOffset,
          size: header.publicKeyMetadataSize,
        },
        { offset: header.descriptorsOffset, size: header.descriptorsSize },
      ],
      {
        name: "auxiliary",
        gapDetail:
          "belong to no listed child and contain non-NUL data. They were not exposed as entries.",
      },
    );
    const limitations = [
      ANDROID_VBMETA_LIMITATIONS.unverified,
      ANDROID_VBMETA_LIMITATIONS.untrusted,
      ...walked.limitations,
      ...authentication.limitations,
      ...auxiliary.limitations,
    ];
    const layoutSupported = header.major === AVB_SUPPORTED_MAJOR;
    if (!layoutSupported)
      limitations.push(
        `Required libavb version ${String(header.major)}.${String(header.minor)} is not a supported major version. Its header, descriptors, and child ranges were decoded with the version-1 layout as an assumption and are unconfirmed.`,
      );
    if (algorithmName === "UNKNOWN")
      limitations.push(
        `Algorithm type ${String(header.algorithmType)} is not a known AVB algorithm; the raw value is retained.`,
      );
    if (header.reservedNonZero)
      limitations.push("The header reserved field contains non-zero bytes.");
    const children: AndroidVbmetaChild[] = [];
    if (header.authenticationSize > 0)
      children.push({
        path: "authentication_block",
        role: "authentication-block",
        offset: AVB_HEADER_SIZE,
        size: header.authenticationSize,
      });
    if (header.publicKeySize > 0)
      children.push({
        path: "public_key",
        role: "public-key",
        offset: auxiliaryOffset + header.publicKeyOffset,
        size: header.publicKeySize,
      });
    if (header.publicKeyMetadataSize > 0)
      children.push({
        path: "public_key_metadata",
        role: "public-key-metadata",
        offset: auxiliaryOffset + header.publicKeyMetadataOffset,
        size: header.publicKeyMetadataSize,
      });
    for (const child of walked.children) children.push(child);
    return {
      imageSize: header.imageSize,
      layoutSupported,
      authenticationAccounted: authentication.accounted,
      auxiliaryAccounted: auxiliary.accounted,
      children,
      limitations,
      metadata: {
        magic: AVB_MAGIC,
        required_libavb_version_major: header.major,
        required_libavb_version_minor: header.minor,
        algorithm_type: header.algorithmType,
        algorithm_name: algorithmName,
        authentication_data_block_size: header.authenticationSize,
        auxiliary_data_block_size: header.auxiliarySize,
        hash_offset: header.hashOffset,
        hash_size: header.hashSize,
        signature_offset: header.signatureOffset,
        signature_size: header.signatureSize,
        public_key_offset: header.publicKeyOffset,
        public_key_size: header.publicKeySize,
        public_key_sha256: publicKey === null ? null : sha256Hex(publicKey),
        public_key_metadata_offset: header.publicKeyMetadataOffset,
        public_key_metadata_size: header.publicKeyMetadataSize,
        descriptors_offset: header.descriptorsOffset,
        descriptors_size: header.descriptorsSize,
        rollback_index: header.rollbackIndex,
        rollback_index_location: header.rollbackIndexLocation,
        flags: header.flags,
        flag_names: flagNames(header.flags, HEADER_FLAGS),
        release_string: header.release.text,
        release_string_bytes_hex: header.release.hex,
        image_size: header.imageSize,
        trailing_bytes: fileSize - header.imageSize,
        signatures_verified: false,
        descriptors: walked.descriptors,
        descriptor_failure: walked.failure,
      },
    };
  });
