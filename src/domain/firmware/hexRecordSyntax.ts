import { err, ok, type Result } from "../result.js";

const INTEL_HEX_MAX_LINE_CHARS = 521;
const SREC_MAX_LINE_CHARS = 514;

export type HexRecordEncoding = "intel-hex" | "srec";

export interface HexRecord {
  readonly type: string;
  readonly address: number;
  readonly data: Uint8Array;
}

interface HexRecordSyntaxFailure {
  readonly kind: "malformed" | "truncated";
  readonly detail: string;
}

const malformed = (detail: string): Result<never, HexRecordSyntaxFailure> =>
  err({ kind: "malformed", detail });

const shortRecord = (
  atEndOfFile: boolean,
  detail: string,
): Result<never, HexRecordSyntaxFailure> =>
  err({ kind: atEndOfFile ? "truncated" : "malformed", detail });

export const LF = 0x0a;
export const CR = 0x0d;
export const COLON = 0x3a;
export const LETTER_S = 0x53;
const SREC_ADDRESS_BYTES: readonly (number | undefined)[] = [
  2,
  2,
  3,
  4,
  undefined,
  2,
  3,
  4,
  3,
  2,
];
export const SREC_DATA_LIMITS: Readonly<Record<string, number>> = {
  S1: 0xffff,
  S2: 0xff_ffff,
  S3: 0xffff_ffff,
};
export const SREC_WIDTH_OF: Readonly<Record<string, "S19" | "S28" | "S37">> = {
  S1: "S19",
  S2: "S28",
  S3: "S37",
  S9: "S19",
  S8: "S28",
  S7: "S37",
};
const HEX_VALUES = ((): Int8Array => {
  const table = new Int8Array(256).fill(-1);
  for (const [value, digit] of [..."0123456789abcdef"].entries()) {
    table[digit.charCodeAt(0)] = value;
    table[digit.toUpperCase().charCodeAt(0)] = value;
  }
  return table;
})();

export const hex = (value: number, digits: number): string =>
  value.toString(16).padStart(digits, "0");

export const readBigEndian = (bytes: Uint8Array): number => {
  let value = 0;
  for (let index = 0; index < bytes.length; index += 1)
    value = value * 256 + bytes[index]!;
  return value;
};

export const maxLineChars = (encoding: HexRecordEncoding): number =>
  encoding === "intel-hex" ? INTEL_HEX_MAX_LINE_CHARS : SREC_MAX_LINE_CHARS;

export const trimTrailingBlanks = (
  line: Uint8Array,
  length: number,
): number => {
  let end = length;
  while (end > 0 && (line[end - 1] === 0x20 || line[end - 1] === 0x09))
    end -= 1;
  return end;
};

const invalidHexDigit = (line: Uint8Array, column: number) =>
  malformed(
    `invalid character 0x${hex(line[column]!, 2)} at column ${String(column + 1)}`,
  );

const decodeHexDigits = (
  line: Uint8Array,
  from: number,
  scratch?: Uint8Array,
): Result<
  {
    readonly bytes: Uint8Array;
    readonly sum: number;
    readonly trailingDigit: boolean;
  },
  HexRecordSyntaxFailure
> => {
  const digits = line.length - from;
  const byteLength = Math.floor(digits / 2);
  const bytes =
    scratch !== undefined && scratch.length >= byteLength
      ? scratch.subarray(0, byteLength)
      : new Uint8Array(byteLength);
  let sum = 0;
  for (let index = 0; index < byteLength; index += 1) {
    const column = from + index * 2;
    const high = HEX_VALUES[line[column]!]!;
    const low = HEX_VALUES[line[column + 1]!]!;
    if (high < 0 || low < 0)
      return invalidHexDigit(line, high < 0 ? column : column + 1);
    const byte = high * 16 + low;
    bytes[index] = byte;
    sum += byte;
  }
  const trailing = from + byteLength * 2;
  const trailingDigit = trailing < line.length;
  if (trailingDigit && HEX_VALUES[line[trailing]!] === -1)
    return invalidHexDigit(line, trailing);
  return ok({ bytes, sum, trailingDigit });
};

const oddDigitFailure = (
  atEndOfFile: boolean,
  byteLength: number,
  requiredBytes: number,
) =>
  shortRecord(
    atEndOfFile && byteLength < requiredBytes,
    `odd number of hex digits (${String(byteLength * 2 + 1)})`,
  );

const startCharacterFailure = (line: Uint8Array, expected: string): string =>
  `invalid character 0x${hex(line[0] ?? 0, 2)} at column 1; a record starts with '${expected}'`;

const INTEL_RECORD_TYPES = [undefined, 0, 2, 4, 2, 4].map((fixed, code) => ({
  name: hex(code, 2),
  fixed,
}));

const parseIntelRecord = (
  line: Uint8Array,
  scratch?: Uint8Array,
  atEndOfFile = false,
): Result<HexRecord, HexRecordSyntaxFailure> => {
  if (line[0] !== COLON) return malformed(startCharacterFailure(line, ":"));
  const decoded = decodeHexDigits(line, 1, scratch);
  if (!decoded.ok) return decoded;
  const { bytes, sum, trailingDigit } = decoded.value;
  const count = bytes[0] ?? 0;
  const requiredBytes = count + 5;
  if (trailingDigit)
    return oddDigitFailure(atEndOfFile, bytes.length, requiredBytes);
  if (bytes.length < 5)
    return shortRecord(
      atEndOfFile,
      `record holds ${String(bytes.length)} bytes; count, address, type and checksum need 5`,
    );
  const typeCode = bytes[3] ?? 0;
  const recordType = INTEL_RECORD_TYPES[typeCode];
  const type = recordType?.name ?? hex(typeCode, 2);
  if (bytes.length !== requiredBytes)
    return shortRecord(
      atEndOfFile && bytes.length < requiredBytes,
      `record type ${type} byte count 0x${hex(count, 2)} declares ${String(count)} data bytes, but the line holds ${String(bytes.length - 5)}`,
    );
  const declared = bytes[bytes.length - 1] ?? 0;
  const computed = -(sum - declared) & 0xff;
  if (declared !== computed)
    return malformed(
      `record type ${type} checksum 0x${hex(declared, 2)} does not match computed 0x${hex(computed, 2)}`,
    );
  if (recordType === undefined) return malformed(`unknown record type ${type}`);
  const fixed = recordType.fixed;
  if (fixed !== undefined && count !== fixed)
    return malformed(
      `record type ${type} requires ${String(fixed)} data bytes, found ${String(count)}`,
    );
  const address = readBigEndian(bytes.subarray(1, 3));
  if (typeCode >= 2 && address !== 0)
    return malformed(
      `record type ${type} requires address 0x0000, found 0x${hex(address, 4)}`,
    );
  return ok({
    type,
    address,
    data: bytes.subarray(4, 4 + count),
  });
};

const parseSrecRecord = (
  line: Uint8Array,
  scratch?: Uint8Array,
  atEndOfFile = false,
): Result<HexRecord, HexRecordSyntaxFailure> => {
  if (line[0] !== LETTER_S) return malformed(startCharacterFailure(line, "S"));
  if (line.length < 2)
    return shortRecord(atEndOfFile, "record has no type character");
  const digit = (line[1] ?? 0) - 0x30;
  if (digit < 0 || digit > 9)
    return malformed(
      `invalid record type character 0x${hex(line[1] ?? 0, 2)} at column 2`,
    );
  const type = `S${String(digit)}`;
  const decoded = decodeHexDigits(line, 2, scratch);
  if (!decoded.ok) return decoded;
  const { bytes, sum, trailingDigit } = decoded.value;
  const count = bytes[0] ?? 0;
  const requiredBytes = count + 1;
  if (trailingDigit)
    return oddDigitFailure(atEndOfFile, bytes.length, requiredBytes);
  if (bytes.length !== requiredBytes)
    return shortRecord(
      atEndOfFile && bytes.length < requiredBytes,
      `record type ${type} byte count 0x${hex(count, 2)} declares ${String(count)} bytes after the count, but the line holds ${String(Math.max(bytes.length - 1, 0))}`,
    );
  const declared = bytes[bytes.length - 1] ?? 0;
  const computed = ~(sum - declared) & 0xff;
  if (declared !== computed)
    return malformed(
      `record type ${type} checksum 0x${hex(declared, 2)} does not match computed 0x${hex(computed, 2)}`,
    );
  const addressBytes = SREC_ADDRESS_BYTES[digit];
  if (addressBytes === undefined)
    return malformed(`reserved record type ${type}`);
  if (count < addressBytes + 1 || (digit >= 5 && count !== addressBytes + 1))
    return malformed(
      `record type ${type} byte count 0x${hex(count, 2)} does not fit its ${String(addressBytes)}-byte address and checksum`,
    );
  return ok({
    type,
    address: readBigEndian(bytes.subarray(1, 1 + addressBytes)),
    data: bytes.subarray(1 + addressBytes, -1),
  });
};

export const parseRecord = (
  encoding: HexRecordEncoding,
  line: Uint8Array,
  scratch?: Uint8Array,
  atEndOfFile = false,
): Result<HexRecord, HexRecordSyntaxFailure> =>
  encoding === "intel-hex"
    ? parseIntelRecord(line, scratch, atEndOfFile)
    : parseSrecRecord(line, scratch, atEndOfFile);
