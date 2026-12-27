import { err, ok, type Result } from "./result.js";
import { BinaryReader } from "./binaryContainer.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";
const UNITYFS_SIGNATURE = Buffer.from("UnityFS\0", "latin1");

export const hasUnityFsHeader = (bytes: Uint8Array): boolean =>
  bytes.length >= UNITYFS_SIGNATURE.length &&
  Buffer.from(bytes.buffer, bytes.byteOffset, UNITYFS_SIGNATURE.length).equals(
    UNITYFS_SIGNATURE,
  );

const UNITYFS_SIGNATURE_PREFIX = Buffer.from("UnityFS", "latin1");

const hasUnityFsHeaderPrefix = (bytes: Uint8Array): boolean =>
  bytes.length >= UNITYFS_SIGNATURE_PREFIX.length &&
  Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    UNITYFS_SIGNATURE_PREFIX.length,
  ).equals(UNITYFS_SIGNATURE_PREFIX);

export const UNITYFS_FLAG_COMPRESSION_MASK = 0x3f;
const UNITYFS_FLAG_BLOCKS_INFO_AT_END = 0x80;
const UNITYFS_FLAG_PADDING_OR_LEGACY_ENCRYPTION = 0x200;
export const UNITYFS_FLAG_USES_BUNDLE_ENCRYPTION = 0x1400;

export const UNITYFS_COMPRESSION_NONE = 0;
export const UNITYFS_COMPRESSION_LZMA = 1;
export const UNITYFS_COMPRESSION_LZ4 = 2;
export const UNITYFS_COMPRESSION_LZ4HC = 3;

export const UNITYFS_FORMAT_VERSION_MIN = 6;
export const UNITYFS_FORMAT_VERSION_MAX = 8;

const unityfsHeaderAligned = (
  formatVersion: number,
  engineMajor: number | undefined,
  engineMinor: number | undefined,
  enginePatch: number | undefined,
): boolean =>
  formatVersion >= 7 ||
  (engineMajor === 2019 &&
    engineMinor === 4 &&
    enginePatch !== undefined &&
    enginePatch >= 15);

type UnityFsRevision = readonly [major: number, minor: number, patch: number];

const parseUnityFsRevision = (value: string): UnityFsRevision | undefined => {
  const match = /^([1-9]\d*)\.(\d+)\.(\d+)(?:[abfpt]\d+(?:c\d+)?)?$/u.exec(
    value,
  );
  if (match === null) return undefined;
  const major = Number(match[1]),
    minor = Number(match[2]),
    patch = Number(match[3]);
  return [major, minor, patch].every(Number.isSafeInteger)
    ? [major, minor, patch]
    : undefined;
};

const hasModernUnityFsFlags = ([
  major,
  minor,
  patch,
]: UnityFsRevision): boolean => {
  if (major < 2020) return false;
  if (major > 2022) return true;
  const minorThreshold = major === 2022 ? 1 : 3;
  const patchThreshold = major === 2020 ? 34 : major === 2021 ? 2 : 1;
  return (
    minor > minorThreshold ||
    (minor === minorThreshold && patch >= patchThreshold)
  );
};

const unityFsLayoutFlags = (
  formatVersion: number,
  engineVersion: string,
  flags: number,
): {
  readonly headerAligned: boolean | undefined;
  readonly dataPadding: boolean | undefined;
  readonly encrypted: boolean | undefined;
} => {
  const revision = parseUnityFsRevision(engineVersion);
  const reusedBit = (flags & UNITYFS_FLAG_PADDING_OR_LEGACY_ENCRYPTION) !== 0;
  const modernBits = (flags & UNITYFS_FLAG_USES_BUNDLE_ENCRYPTION) !== 0;
  if (revision === undefined)
    return {
      headerAligned: formatVersion >= 7 ? true : undefined,
      dataPadding: reusedBit ? undefined : false,
      encrypted: reusedBit || modernBits ? undefined : false,
    };
  const modern = hasModernUnityFsFlags(revision);
  return {
    headerAligned: unityfsHeaderAligned(formatVersion, ...revision),
    dataPadding: modern && reusedBit,
    encrypted: modern ? modernBits : modernBits ? undefined : reusedBit,
  };
};

const UNITYFS_HEADER_STRING_MAX = 1024;
const UNITYFS_VERSION_STRINGS_OFFSET = UNITYFS_SIGNATURE.length + 4;
const UNITYFS_HEADER_TAIL_BYTES = 8 + 4 + 4 + 4;

export const UNITYFS_HEADER_PREFIX_BYTES =
  UNITYFS_VERSION_STRINGS_OFFSET +
  2 * UNITYFS_HEADER_STRING_MAX +
  UNITYFS_HEADER_TAIL_BYTES;

export interface UnityFsHeaderFacts {
  readonly formatVersion: number;
  readonly playerVersion: string;
  readonly engineVersion: string;
  readonly declaredSize: bigint;
  readonly compressedBlocksInfoSize: number;
  readonly uncompressedBlocksInfoSize: number;
  readonly flags: number;
  readonly afterFixed: number;
}

export interface UnityFsBundleLayout {
  readonly status: "available";
  readonly afterFixed: number;
  readonly afterHeader: number;
  readonly blocksInfoOffset: number;
  readonly unalignedDataStart: number;
  readonly dataStart: number;
  readonly dataEnd: number;
}

export interface UnityFsBundleExtent {
  readonly declaredSize: number;
  readonly blocksInfoAtEnd: boolean;
  readonly layout:
    | UnityFsBundleLayout
    | { readonly status: "encrypted" | "unsupported-layout" };
}

type UnityFsExtentIssue =
  | "unsupported-version"
  | "truncated"
  | "short-header"
  | "short-padded-header"
  | "short-blocks-info"
  | "short-data";

const align16 = (position: number): number => Math.ceil(position / 16) * 16;

export const unityFsBundleExtent = (
  facts: UnityFsHeaderFacts,
  fileSize: number,
): Result<UnityFsBundleExtent, UnityFsExtentIssue> => {
  if (
    facts.formatVersion < UNITYFS_FORMAT_VERSION_MIN ||
    facts.formatVersion > UNITYFS_FORMAT_VERSION_MAX
  )
    return err("unsupported-version");
  if (facts.declaredSize > BigInt(fileSize)) return err("truncated");
  const declaredSize = Number(facts.declaredSize);
  const { afterFixed, compressedBlocksInfoSize } = facts;
  if (declaredSize < afterFixed) return err("short-header");
  const flags = unityFsLayoutFlags(
    facts.formatVersion,
    facts.engineVersion,
    facts.flags,
  );
  const afterHeader = flags.headerAligned ? align16(afterFixed) : afterFixed;
  if (declaredSize < afterHeader) return err("short-padded-header");
  if (compressedBlocksInfoSize > declaredSize - afterHeader)
    return err("short-blocks-info");
  const blocksInfoAtEnd = (facts.flags & UNITYFS_FLAG_BLOCKS_INFO_AT_END) !== 0;
  if (flags.encrypted === true)
    return ok({
      declaredSize,
      blocksInfoAtEnd,
      layout: { status: "encrypted" },
    });
  if (
    flags.encrypted === undefined ||
    flags.headerAligned === undefined ||
    flags.dataPadding === undefined
  )
    return ok({
      declaredSize,
      blocksInfoAtEnd,
      layout: { status: "unsupported-layout" },
    });
  const blocksInfoOffset = blocksInfoAtEnd
    ? declaredSize - compressedBlocksInfoSize
    : afterHeader;
  const unalignedDataStart = blocksInfoAtEnd
    ? afterHeader
    : blocksInfoOffset + compressedBlocksInfoSize;
  const dataStart = flags.dataPadding
    ? align16(unalignedDataStart)
    : unalignedDataStart;
  const dataEnd = blocksInfoAtEnd ? blocksInfoOffset : declaredSize;
  if (dataStart > dataEnd) return err("short-data");
  return ok({
    declaredSize,
    blocksInfoAtEnd,
    layout: {
      status: "available",
      afterFixed,
      afterHeader,
      blocksInfoOffset,
      unalignedDataStart,
      dataStart,
      dataEnd,
    },
  });
};

export type UnityFsHeaderObservation =
  | {
      readonly state: "complete";
      readonly facts: UnityFsHeaderFacts;
    }
  | {
      readonly state: "truncated";
      readonly availableBytes: number;
      readonly requiredBytes: number;
      readonly lowerBound: boolean;
    }
  | {
      readonly state: "malformed";
      readonly detail: string;
    };

export const observeUnityFsHeader = (
  bytes: Uint8Array,
  fileSize = bytes.length,
): UnityFsHeaderObservation | undefined => {
  if (
    fileSize === bytes.length &&
    bytes.length < UNITYFS_SIGNATURE.length &&
    hasUnityFsHeaderPrefix(bytes)
  )
    return {
      state: "truncated",
      availableBytes: bytes.length,
      requiredBytes: UNITYFS_SIGNATURE.length,
      lowerBound: false,
    };
  if (!hasUnityFsHeader(bytes)) return undefined;
  let cursor = UNITYFS_VERSION_STRINGS_OFFSET;
  const readString = (
    label: string,
  ):
    | { readonly state: "ok"; readonly value: string }
    | { readonly state: "truncated" }
    | { readonly state: "malformed"; readonly detail: string } => {
    const start = cursor;
    while (
      cursor < bytes.length &&
      cursor - start < UNITYFS_HEADER_STRING_MAX
    ) {
      if (bytes[cursor] === 0) {
        const value = decodeUtf8PreservingBomOrNull(
          bytes.subarray(start, cursor),
        );
        if (value === null)
          return { state: "malformed", detail: `${label} is not valid UTF-8` };
        cursor += 1;
        return { state: "ok", value };
      }
      cursor += 1;
    }
    if (cursor - start >= UNITYFS_HEADER_STRING_MAX)
      return {
        state: "malformed",
        detail: `${label} is not NUL-terminated within ${String(UNITYFS_HEADER_STRING_MAX)} bytes`,
      };
    return { state: "truncated" };
  };
  const playerVersion = readString("player version");
  if (playerVersion.state === "malformed") return playerVersion;
  if (playerVersion.state === "truncated")
    return {
      state: "truncated",
      availableBytes: bytes.length,
      requiredBytes:
        Math.max(bytes.length, UNITYFS_VERSION_STRINGS_OFFSET) +
        2 +
        UNITYFS_HEADER_TAIL_BYTES,
      lowerBound: true,
    };
  const engineVersion = readString("engine version");
  if (engineVersion.state === "malformed") return engineVersion;
  if (engineVersion.state === "truncated")
    return {
      state: "truncated",
      availableBytes: bytes.length,
      requiredBytes: bytes.length + 1 + UNITYFS_HEADER_TAIL_BYTES,
      lowerBound: true,
    };
  const requiredBytes = cursor + UNITYFS_HEADER_TAIL_BYTES;
  if (requiredBytes > bytes.length)
    return {
      state: "truncated",
      availableBytes: bytes.length,
      requiredBytes,
      lowerBound: false,
    };
  const fixed = cursor;
  const reader = BinaryReader.fromView(bytes, false, "unityfs");
  return {
    state: "complete",
    facts: {
      formatVersion: reader.u32(8),
      playerVersion: playerVersion.value,
      engineVersion: engineVersion.value,
      declaredSize: reader.word(fixed, 64),
      compressedBlocksInfoSize: reader.u32(fixed + 8),
      uncompressedBlocksInfoSize: reader.u32(fixed + 12),
      flags: reader.u32(fixed + 16),
      afterFixed: fixed + UNITYFS_HEADER_TAIL_BYTES,
    },
  };
};

export const readUnityFsHeaderFacts = (
  bytes: Uint8Array,
): UnityFsHeaderFacts | undefined => {
  const observed = observeUnityFsHeader(bytes);
  return observed?.state === "complete" ? observed.facts : undefined;
};
