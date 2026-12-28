import { crc32 } from "node:zlib";
import { BinaryReader, bufferView } from "../binaryContainer.js";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

const UBOOT_ENV_FORMAT = "uboot-env";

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
  readonly offset: number;
  readonly length: number;
  readonly name: UbootEnvField;
  readonly value: UbootEnvField;
  readonly hasEquals: boolean;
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
  readonly terminatorOffset: number | null;
  readonly paddingBytes: number;
  readonly variables: readonly UbootEnvVariable[];
  readonly coverage: UbootEnvCoverage;
}

export interface ParseUbootEnvOptions {
  readonly offset?: number;
  readonly size?: number;
  readonly redundant?: boolean;
  readonly maxVariables?: number;
  readonly maxDataBytes?: number;
}

const SECRET_NAME_PATTERN = /(?:password|passwd|secret|token|key)/i;
const EQUALS_BYTE = 0x3d;

const decodeField = (bytes: Uint8Array): UbootEnvField => {
  const text = decodeUtf8PreservingBomOrNull(bytes);
  return text === null
    ? { hex: bufferView(bytes).toString("hex"), nonUtf8: true }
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

export type UbootEnvParseFailure =
  | ParseFailureError<"malformed">
  | ParseFailureError<"truncated">
  | ParseFailureError<"limit">;

export const parseUbootEnvBlock = (
  bytes: Uint8Array,
  options: ParseUbootEnvOptions = {},
): Result<UbootEnvBlock, UbootEnvParseFailure> => {
  const offset = options.offset ?? 0;
  const redundant = options.redundant ?? false;
  const maxVariables = options.maxVariables ?? UBOOT_ENV_DEFAULT_MAX_VARIABLES;
  const maxDataBytes = options.maxDataBytes ?? UBOOT_ENV_DEFAULT_MAX_DATA_BYTES;
  const headerBytes =
    UBOOT_ENV_CRC_BYTES + (redundant ? UBOOT_ENV_FLAGS_BYTES : 0);

  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length) {
    return err(
      malformedInput(
        UBOOT_ENV_FORMAT,
        `offset ${String(offset)} is outside the ${bytes.length}-byte input`,
        {
          field: "offset",
          ...(Number.isSafeInteger(offset) ? { offset } : {}),
        },
      ),
    );
  }
  if (!Number.isSafeInteger(maxVariables) || maxVariables < 0) {
    return err(
      malformedInput(
        UBOOT_ENV_FORMAT,
        `maxVariables ${String(maxVariables)} must be a non-negative safe integer`,
        { field: "maxVariables", offset },
      ),
    );
  }
  if (!Number.isSafeInteger(maxDataBytes) || maxDataBytes < 0) {
    return err(
      malformedInput(
        UBOOT_ENV_FORMAT,
        `maxDataBytes ${String(maxDataBytes)} must be a non-negative safe integer`,
        { field: "maxDataBytes", offset },
      ),
    );
  }
  const size = options.size ?? bytes.length - offset;
  if (!Number.isSafeInteger(size) || size < 0 || size > bytes.length - offset) {
    return err(
      malformedInput(
        UBOOT_ENV_FORMAT,
        `block range [${offset}, ${offset + size}) is outside the ${bytes.length}-byte input`,
        { field: "size", offset },
      ),
    );
  }
  if (size < headerBytes) {
    return err(
      truncatedInput(
        UBOOT_ENV_FORMAT,
        `block size ${size} is smaller than the ${headerBytes}-byte header`,
        {
          field: "header",
          offset,
          extent: { availableBytes: size, requiredBytes: headerBytes },
        },
      ),
    );
  }

  const dataOffset = offset + headerBytes;
  const dataLength = size - headerBytes;
  if (dataLength > maxDataBytes) {
    return err(
      decodeLimit(
        UBOOT_ENV_FORMAT,
        `data length ${dataLength} exceeds the ${maxDataBytes}-byte limit`,
        {
          name: "maxDataBytes",
          maximum: maxDataBytes,
          required: dataLength,
        },
        { field: "data", offset: dataOffset },
      ),
    );
  }

  const header = bytes.subarray(offset, dataOffset);
  const storedCrcLe = BinaryReader.fromView(header, true, UBOOT_ENV_FORMAT).u32(
    0,
  );
  const bigEndianHeader = BinaryReader.fromView(
    header,
    false,
    UBOOT_ENV_FORMAT,
  );
  const storedCrcBe = bigEndianHeader.u32(0);
  const flagsOffset = redundant ? offset + UBOOT_ENV_CRC_BYTES : null;
  const flags = redundant ? bigEndianHeader.u8(UBOOT_ENV_CRC_BYTES) : null;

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

  return ok({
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
  });
};
