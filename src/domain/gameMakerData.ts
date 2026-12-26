import { BinaryReader } from "./binaryContainer.js";
import type { GameMakerDataMetadata } from "./formatMetadata/gameMakerDataMetadata.js";
import { hexLiteral as hex } from "./hexLiteral.js";
import { malformedInput, truncatedInput } from "./parseFailure.js";

export const GAMEMAKER_DATA_FORMAT = "gamemaker-data";
export const GAMEMAKER_CHUNK_HEADER_BYTES = 8;
export const GAMEMAKER_GEN8_BYTES = 0x7c;

const CHUNK_NAME = /^[A-Z0-9]{4}$/u;

const readerOf = (bytes: Uint8Array): BinaryReader =>
  BinaryReader.fromView(bytes, true, GAMEMAKER_DATA_FORMAT);

export const gameMakerWord = (bytes: Uint8Array): number =>
  readerOf(bytes).u32(0);

const nameAt = (bytes: Uint8Array, at: number): string =>
  Buffer.from(bytes.subarray(at, at + 4)).toString("latin1");

export interface GameMakerChunk {
  readonly index: number;
  readonly name: string;
  readonly offset: number;
  readonly declaredBytes: number;
}

export const parseGameMakerForm = (
  header: Uint8Array,
): { readonly formBytes: number; readonly end: number } => {
  if (nameAt(header, 0) !== "FORM")
    throw malformedInput(
      GAMEMAKER_DATA_FORMAT,
      "The file does not start with a FORM chunk.",
      { offset: 0, field: "FORM" },
    );
  const formBytes = readerOf(header).u32(4);
  return { formBytes, end: GAMEMAKER_CHUNK_HEADER_BYTES + formBytes };
};

export const parseGameMakerChunkHeader = (
  header: Uint8Array,
  at: number,
  index: number,
): GameMakerChunk => {
  const name = nameAt(header, 0);
  if (!CHUNK_NAME.test(name))
    throw malformedInput(
      GAMEMAKER_DATA_FORMAT,
      `The chunk at offset ${hex(at)} does not have a four-character name.`,
      { offset: at, field: "chunk-name" },
    );
  return {
    index,
    name,
    offset: at + GAMEMAKER_CHUNK_HEADER_BYTES,
    declaredBytes: readerOf(header).u32(4),
  };
};

export type GameMakerHeaderObservation =
  | { readonly state: "complete"; readonly generalBytes: number }
  | { readonly state: "incomplete" };

export const observeGameMakerHeader = (
  prefix: Uint8Array,
  fileSize: number,
): GameMakerHeaderObservation | undefined => {
  if (nameAt(prefix, 0) !== "FORM" || nameAt(prefix, 8) !== "GEN8")
    return undefined;
  if (prefix.length < 2 * GAMEMAKER_CHUNK_HEADER_BYTES)
    return { state: "incomplete" };
  const { end } = parseGameMakerForm(prefix);
  const general = parseGameMakerChunkHeader(
    prefix.subarray(GAMEMAKER_CHUNK_HEADER_BYTES),
    GAMEMAKER_CHUNK_HEADER_BYTES,
    0,
  );
  return end <= fileSize && general.offset + general.declaredBytes <= end
    ? { state: "complete", generalBytes: general.declaredBytes }
    : { state: "incomplete" };
};

export interface GameMakerGeneralInfo {
  readonly facts: Pick<
    GameMakerDataMetadata,
    | "bytecode_version"
    | "debugger_disabled"
    | "game_id"
    | "version"
    | "window"
    | "info_flags"
    | "timestamp"
    | "steam_app_id"
  >;
  readonly strings: {
    readonly file_name: number;
    readonly configuration: number;
    readonly name: number;
    readonly display_name: number;
  };
}

export const parseGameMakerGeneralInfo = (
  bytes: Uint8Array,
  at: number,
): GameMakerGeneralInfo => {
  if (bytes.length < GAMEMAKER_GEN8_BYTES)
    throw truncatedInput(
      GAMEMAKER_DATA_FORMAT,
      `The GEN8 chunk at offset ${hex(at)} has ${String(bytes.length)} of the ${String(GAMEMAKER_GEN8_BYTES)} bytes this reader needs.`,
      {
        offset: at,
        field: "GEN8",
        extent: {
          availableBytes: bytes.length,
          requiredBytes: GAMEMAKER_GEN8_BYTES,
        },
      },
    );
  const reader = readerOf(bytes);
  return {
    facts: {
      debugger_disabled: bytes[0] !== 0,
      bytecode_version: bytes[1] ?? 0,
      game_id: reader.u32(0x14),
      version: {
        major: reader.u32(0x2c),
        minor: reader.u32(0x30),
        release: reader.u32(0x34),
        build: reader.u32(0x38),
      },
      window: { width: reader.u32(0x3c), height: reader.u32(0x40) },
      info_flags: reader.u32(0x44),
      timestamp: (
        BigInt(reader.u32(0x5c)) +
        (BigInt(reader.u32(0x60)) << 32n)
      ).toString(),
      steam_app_id: reader.u32(0x78) | 0,
    },
    strings: {
      file_name: reader.u32(0x04),
      configuration: reader.u32(0x08),
      name: reader.u32(0x28),
      display_name: reader.u32(0x64),
    },
  };
};
