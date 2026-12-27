import { crc32 } from "node:zlib";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

export const UBOOT_ENV_CRC_BYTES = 4;
export const UBOOT_ENV_FLAGS_BYTES = 1;
export const UBOOT_ENV_DEFAULT_MAX_VARIABLES = 4_096;
export const UBOOT_ENV_DEFAULT_MAX_DATA_BYTES = 1024 * 1024;

export type UbootEnvEndianness = "little" | "big" | "ambiguous";

export type UbootEnvVerification =
  | { readonly status: "verified"; readonly endianness: UbootEnvEndianness }
  | { readonly status: "mismatch" };

export type UbootEnvField =
  | { readonly text: string; readonly nonUtf8: false }
  | { readonly hex: string; readonly nonUtf8: true };

export interface UbootEnvVariable {
  /** Byte offset of the entry within the input buffer. */
  readonly offset: number;
  /** Entry length in bytes, excluding its trailing NUL byte. */
  readonly length: number;
  readonly name: UbootEnvField;
  readonly value: UbootEnvField;
  /** False when an entry had no `=` separator before its NUL terminator. */
  readonly hasEquals: boolean;
  /** Heuristic hint based on the variable name; does not inspect the value. */
  readonly secretHint: boolean;
}

export type UbootEnvCoverage =
  | "complete"
  | "missing-terminator"
  | "limit-reached";

export interface UbootEnvBlock {
  readonly crcOffset: number;
  readonly storedCrcLe: number;
  readonly storedCrcBe: number;
  readonly computedCrc: number;
  readonly verification: UbootEnvVerification;
  readonly redundant: boolean;
  readonly flagsOffset: number | null;
  readonly flags: number | null;
  readonly dataOffset: number;
  readonly dataLength: number;
  /** Byte offset of the empty-string terminator NUL, or null when missing or stopped by limit. */
  readonly terminatorOffset: number | null;
  readonly paddingBytes: number;
  readonly variables: readonly UbootEnvVariable[];
  readonly coverage: UbootEnvCoverage;
}

export interface ParseUbootEnvOptions {
  /** Start offset of the environment block within `bytes`. Defaults to `0`. */
  readonly offset?: number;
  /** Total block length including CRC (and optional flags byte). Defaults to remaining bytes. */
  readonly size?: number;
  /** True when a 1-byte redundant-environment flags field follows the 4-byte CRC32. */
  readonly redundant?: boolean;
  readonly maxVariables?: number;
  readonly maxDataBytes?: number;
}

export type ParseUbootEnvResult =
  | { readonly ok: true; readonly block: UbootEnvBlock }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid-range"
        | "truncated-header"
        | "data-size-exceeded";
      readonly detail: string;
    };

const SECRET_NAME_PATTERN = /(?:password|passwd|secret|token|key)/i;
const EQUALS_BYTE = 0x3d;

const decodeField = (bytes: Uint8Array): UbootEnvField => {
  const text = decodeUtf8PreservingBomOrNull(bytes);
  return text === null
    ? {
        hex: Buffer.from(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        ).toString("hex"),
        nonUtf8: true,
      }
    : { text, nonUtf8: false };
};

const verifyCrc = (
  storedCrcLe: number,
  storedCrcBe: number,
  computedCrc: number,
): UbootEnvVerification => {
  const matchesLe = storedCrcLe === computedCrc;
  const matchesBe = storedCrcBe === computedCrc;
  if (matchesLe && matchesBe) {
    return { status: "verified", endianness: "ambiguous" };
  }
  if (matchesLe) return { status: "verified", endianness: "little" };
  if (matchesBe) return { status: "verified", endianness: "big" };
  return { status: "mismatch" };
};

/**
 * Parse a single U-Boot environment block at an explicit offset.
 * Verifies the CRC32 in both byte orders and still parses variables on mismatch,
 * marking the block as unverified.
 */
export const parseUbootEnvBlock = (
  bytes: Uint8Array,
  options: ParseUbootEnvOptions = {},
): ParseUbootEnvResult => {
  const offset = options.offset ?? 0;
  const redundant = options.redundant ?? false;
  const maxVariables = options.maxVariables ?? UBOOT_ENV_DEFAULT_MAX_VARIABLES;
  const maxDataBytes = options.maxDataBytes ?? UBOOT_ENV_DEFAULT_MAX_DATA_BYTES;
  const headerBytes =
    UBOOT_ENV_CRC_BYTES + (redundant ? UBOOT_ENV_FLAGS_BYTES : 0);

  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length) {
    return {
      ok: false,
      reason: "invalid-range",
      detail: `offset ${String(offset)} is outside the ${bytes.length}-byte input`,
    };
  }
  if (!Number.isSafeInteger(maxVariables) || maxVariables < 0) {
    return {
      ok: false,
      reason: "invalid-range",
      detail: `maxVariables ${String(maxVariables)} must be a non-negative safe integer`,
    };
  }
  if (!Number.isSafeInteger(maxDataBytes) || maxDataBytes < 0) {
    return {
      ok: false,
      reason: "invalid-range",
      detail: `maxDataBytes ${String(maxDataBytes)} must be a non-negative safe integer`,
    };
  }
  const size = options.size ?? bytes.length - offset;
  if (
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > bytes.length - offset
  ) {
    return {
      ok: false,
      reason: "invalid-range",
      detail: `block range [${offset}, ${offset + size}) is outside the ${bytes.length}-byte input`,
    };
  }
  if (size < headerBytes) {
    return {
      ok: false,
      reason: "truncated-header",
      detail: `block size ${size} is smaller than the ${headerBytes}-byte header`,
    };
  }

  const dataOffset = offset + headerBytes;
  const dataLength = size - headerBytes;
  if (dataLength > maxDataBytes) {
    return {
      ok: false,
      reason: "data-size-exceeded",
      detail: `data length ${dataLength} exceeds the ${maxDataBytes}-byte limit`,
    };
  }

  const view = new DataView(
    bytes.buffer,
    bytes.byteOffset + offset,
    headerBytes,
  );
  const storedCrcLe = view.getUint32(0, true);
  const storedCrcBe = view.getUint32(0, false);
  const flagsOffset = redundant ? offset + UBOOT_ENV_CRC_BYTES : null;
  const flags = redundant ? view.getUint8(UBOOT_ENV_CRC_BYTES) : null;

  const data = bytes.subarray(dataOffset, dataOffset + dataLength);
  const computedCrc = crc32(data) >>> 0;
  const verification = verifyCrc(storedCrcLe, storedCrcBe, computedCrc);

  const variables: UbootEnvVariable[] = [];
  let cursor = 0;
  let terminatorOffset: number | null = null;
  let coverage: UbootEnvCoverage = "missing-terminator";

  while (cursor < data.length) {
    const nul = data.indexOf(0, cursor);
    if (nul === -1) break;
    if (nul === cursor) {
      terminatorOffset = dataOffset + cursor;
      coverage = "complete";
      break;
    }
    if (variables.length >= maxVariables) {
      coverage = "limit-reached";
      break;
    }
    const entry = data.subarray(cursor, nul);
    const eq = entry.indexOf(EQUALS_BYTE);
    const hasEquals = eq !== -1;
    const name = decodeField(hasEquals ? entry.subarray(0, eq) : entry);
    const value = decodeField(
      hasEquals ? entry.subarray(eq + 1) : new Uint8Array(0),
    );
    variables.push({
      offset: dataOffset + cursor,
      length: entry.length,
      name,
      value,
      hasEquals,
      secretHint: !name.nonUtf8 && SECRET_NAME_PATTERN.test(name.text),
    });
    cursor = nul + 1;
  }

  const paddingBytes =
    terminatorOffset === null
      ? 0
      : dataOffset + dataLength - (terminatorOffset + 1);

  return {
    ok: true,
    block: {
      crcOffset: offset,
      storedCrcLe,
      storedCrcBe,
      computedCrc,
      verification,
      redundant,
      flagsOffset,
      flags,
      dataOffset,
      dataLength,
      terminatorOffset,
      paddingBytes,
      variables,
      coverage,
    },
  };
};
