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

const decodePercentEscapes = (value: string): string | null => {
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
  return decodeUtf8PreservingBomOrNull(bytes.subarray(0, written));
};

export const percentDecodeUrlPath = (value: string): string | null => {
  const decoded = /%[0-9a-f]{2}/iu.test(value)
    ? decodePercentEscapes(value)
    : value;
  return decoded?.includes("\0") ? null : decoded;
};
