import { BinaryReader, bufferView, readUint32At } from "./binaryContainer.js";

export const hasGodotPckHeader = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 && readUint32At(bytes, 0, false) === 0x47445043;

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

export const godotPckHeaderEnd = (start: number, version: number): number =>
  start + (version === 1 ? 84 : version === 2 ? 96 : 104);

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
