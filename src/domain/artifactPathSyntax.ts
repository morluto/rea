import { hexDigitValue } from "../kernel/hexDigitValue.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

export const hasScheme = (value: string): boolean =>
  /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(value);

export const looksExternal = (value: string): boolean =>
  hasScheme(value) || value.startsWith("//");

export const stripQueryAndFragment = (value: string): string =>
  value.split("#", 1)[0]?.split("?", 1)[0] ?? "";

export const isDirectoryPathForm = (path: string): boolean =>
  path.endsWith("/") ||
  path.endsWith("/.") ||
  path.endsWith("/..") ||
  path === "." ||
  path === "..";

export const admitsCanonicalPathSyntax = (value: string): boolean =>
  !value.includes("\0") &&
  !value.includes("\\") &&
  !/%(?:2e|2f|5c)/iu.test(value);

const isUrlTrimmed = (code: number): boolean => code <= 0x20;

export const htmlUrlText = (value: string): string => {
  let start = 0;
  let end = value.length;
  while (start < end && isUrlTrimmed(value.charCodeAt(start))) start += 1;
  while (end > start && isUrlTrimmed(value.charCodeAt(end - 1))) end -= 1;
  return value.slice(start, end).replace(/[\t\n\r]/gu, "");
};

export const percentDecodeBytes = (value: string): Buffer => {
  const bytes = Buffer.from(value, "utf8");
  let written = 0;
  for (let read = 0; read < bytes.length; read++) {
    const byte = bytes[read]!;
    if (byte === 0x25 && read + 2 < bytes.length) {
      const high = hexDigitValue(bytes[read + 1]!);
      const low = hexDigitValue(bytes[read + 2]!);
      if (high >= 0 && low >= 0) {
        bytes[written++] = (high << 4) | low;
        read += 2;
        continue;
      }
    }
    bytes[written++] = byte;
  }
  return bytes.subarray(0, written);
};

export const percentDecodeUrlPath = (value: string): string | null => {
  const decoded = /%[0-9a-f]{2}/iu.test(value)
    ? decodeUtf8PreservingBomOrNull(percentDecodeBytes(value))
    : value;
  return decoded?.includes("\0") ? null : decoded;
};

const scanPercentDecodedBytes = (
  value: string,
  start: number,
  visit: (byte: number) => void,
): void => {
  for (let index = start; index < value.length;) {
    if (value.charCodeAt(index) === 0x25 && index + 2 < value.length) {
      const high = hexDigitValue(value.charCodeAt(index + 1));
      const low = hexDigitValue(value.charCodeAt(index + 2));
      if (high >= 0 && low >= 0) {
        visit((high << 4) | low);
        index += 3;
        continue;
      }
    }
    const codePoint = value.codePointAt(index)!;
    const scalar =
      codePoint >= 0xd800 && codePoint <= 0xdfff ? 0xfffd : codePoint;
    if (scalar < 0x80) visit(scalar);
    else if (scalar < 0x800) {
      visit(0xc0 | (scalar >> 6));
      visit(0x80 | (scalar & 0x3f));
    } else if (scalar < 0x10000) {
      visit(0xe0 | (scalar >> 12));
      visit(0x80 | ((scalar >> 6) & 0x3f));
      visit(0x80 | (scalar & 0x3f));
    } else {
      visit(0xf0 | (scalar >> 18));
      visit(0x80 | ((scalar >> 12) & 0x3f));
      visit(0x80 | ((scalar >> 6) & 0x3f));
      visit(0x80 | (scalar & 0x3f));
    }
    index += codePoint > 0xffff ? 2 : 1;
  }
};

const base64Value = (byte: number): number => {
  if (byte >= 0x41 && byte <= 0x5a) return byte - 0x41;
  if (byte >= 0x61 && byte <= 0x7a) return byte - 0x61 + 26;
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30 + 52;
  if (byte === 0x2b) return 62;
  if (byte === 0x2f) return 63;
  return -1;
};

const isBase64Whitespace = (byte: number): boolean =>
  byte === 0x09 ||
  byte === 0x0a ||
  byte === 0x0c ||
  byte === 0x0d ||
  byte === 0x20;

export const decodeInlineDataUrl = (
  value: string,
  maxBytes: number,
):
  | { readonly kind: "decoded"; readonly bytes: Buffer }
  | { readonly kind: "invalid" | "no_data" | "too_large" } => {
  let serialized: string;
  try {
    const url = new URL(value);
    url.hash = "";
    serialized = url.href;
  } catch {
    return { kind: "invalid" };
  }
  const comma = serialized.indexOf(",");
  if (comma < 0) return { kind: "no_data" };
  const base64 =
    serialized
      .slice(serialized.lastIndexOf(";", comma) + 1, comma)
      .replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/gu, "")
      .toLowerCase() === "base64";
  let decodedLength = 0;
  if (base64) {
    let significant = 0;
    let padding = 0;
    let invalid = false;
    scanPercentDecodedBytes(serialized, comma + 1, (byte) => {
      if (isBase64Whitespace(byte)) return;
      if (byte === 0x3d) padding += 1;
      else if (padding > 0 || base64Value(byte) < 0) invalid = true;
      else significant += 1;
    });
    const total = significant + padding;
    if (
      invalid ||
      padding > 2 ||
      (padding > 0 && total % 4 !== 0) ||
      significant % 4 === 1
    )
      return { kind: "invalid" };
    decodedLength = Math.floor((significant * 6) / 8);
  } else
    scanPercentDecodedBytes(serialized, comma + 1, () => {
      decodedLength += 1;
    });
  if (decodedLength > maxBytes) return { kind: "too_large" };
  const bytes = Buffer.alloc(decodedLength);
  let written = 0;
  if (base64) {
    let accumulator = 0;
    let bits = 0;
    scanPercentDecodedBytes(serialized, comma + 1, (byte) => {
      const digit = base64Value(byte);
      if (digit < 0) return;
      accumulator = (accumulator << 6) | digit;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes[written++] = (accumulator >> bits) & 0xff;
      }
    });
  } else
    scanPercentDecodedBytes(serialized, comma + 1, (byte) => {
      bytes[written++] = byte;
    });
  return { kind: "decoded", bytes };
};
