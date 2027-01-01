import { BinaryReader, bufferView, readUint32At } from "./binaryContainer.js";

const GODOT_PCK_MAGIC = Uint8Array.of(0x47, 0x44, 0x50, 0x43);

export const hasGodotPckHeader = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 && readUint32At(bytes, 0, false) === 0x47445043;

export const endsInsideGodotPckMagic = (
  bytes: Uint8Array,
  fileSize: number,
): boolean =>
  bytes.length > 0 &&
  bytes.length === fileSize &&
  bytes.length < GODOT_PCK_MAGIC.length &&
  bytes.every((byte, index) => byte === GODOT_PCK_MAGIC[index]);

export interface GodotPckHeaderFacts {
  readonly formatVersion: number;
  readonly engineMajor: number;
  readonly engineMinor: number;
  readonly enginePatch: number;
}

const pckReader = (bytes: Uint8Array): BinaryReader =>
  new BinaryReader(bufferView(bytes), true, "godot-pck");

export const readGodotPckHeaderFacts = (
  bytes: Uint8Array,
): GodotPckHeaderFacts => {
  const reader = pckReader(bytes);
  return {
    formatVersion: reader.u32(4),
    engineMajor: reader.u32(8),
    engineMinor: reader.u32(12),
    enginePatch: reader.u32(16),
  };
};

export const GODOT_PCK_FIXED_HEADER_BYTES = 40;
export const GODOT_PCK_RESERVED_BYTES = 64;

export const godotPckHeaderEnd = (start: number, version: number): number =>
  start +
  (version === 1 ? 20 : version === 2 ? 32 : GODOT_PCK_FIXED_HEADER_BYTES) +
  GODOT_PCK_RESERVED_BYTES;

export type GodotPckHeaderObservation =
  | {
      readonly state: "complete";
      readonly facts: GodotPckHeaderFacts;
    }
  | {
      readonly state: "truncated";
      readonly availableBytes: number;
      readonly requiredBytes: number;
    }
  | {
      readonly state: "unsupported-version";
      readonly formatVersion: number;
    };

const GODOT_PCK_VERSION_FIELD_END = 8;
const GODOT_PCK_MIN_HEADER_BYTES = godotPckHeaderEnd(0, 1);
export const GODOT_PCK_HEADER_PREFIX_BYTES = godotPckHeaderEnd(0, 4);

export const observeGodotPckHeader = (
  bytes: Uint8Array,
  fileSize = bytes.length,
): GodotPckHeaderObservation | undefined => {
  if (!hasGodotPckHeader(bytes))
    return endsInsideGodotPckMagic(bytes, fileSize)
      ? {
          state: "truncated",
          availableBytes: bytes.length,
          requiredBytes: GODOT_PCK_MIN_HEADER_BYTES,
        }
      : undefined;
  const formatVersion =
    bytes.length >= GODOT_PCK_VERSION_FIELD_END
      ? pckReader(bytes).u32(4)
      : undefined;
  if (formatVersion !== undefined && ![1, 2, 3, 4].includes(formatVersion))
    return { state: "unsupported-version", formatVersion };
  const requiredBytes =
    formatVersion === undefined
      ? GODOT_PCK_MIN_HEADER_BYTES
      : godotPckHeaderEnd(0, formatVersion);
  if (bytes.length < requiredBytes)
    return {
      state: "truncated",
      availableBytes: bytes.length,
      requiredBytes,
    };
  return { state: "complete", facts: readGodotPckHeaderFacts(bytes) };
};

export const godotPckDataStartsAfterHeader = (
  packStart: number,
  formatVersion: number,
  offset: number,
): boolean => offset >= godotPckHeaderEnd(packStart, formatVersion);

export type GodotPckTrailerFacts =
  | { readonly state: "absent" }
  | {
      readonly state: "declared";
      readonly packBytes: bigint;
      readonly start: number | null;
      readonly end: number;
    };

export const readGodotPckTrailerFacts = (
  trailer: Uint8Array,
  fileSize: number,
): GodotPckTrailerFacts => {
  if (!hasGodotPckHeader(trailer.subarray(8, 12))) return { state: "absent" };
  const packBytes = pckReader(trailer).word(0, 64);
  const end = fileSize - 12;
  return {
    state: "declared",
    packBytes,
    start: packBytes > BigInt(end) ? null : end - Number(packBytes),
    end,
  };
};
