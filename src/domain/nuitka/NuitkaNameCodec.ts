/**
 * Nuitka member name codec and safe logical path generation for the
 * KAX/KAY stream layouts. Encoding follows the
 * carrier dialect: POSIX narrow bytes (UTF-8 with reversible \xNN escapes
 * for invalid sequences) and Windows UTF-16LE. Names are NUL-terminated
 * and limited to NUITKA_NAME_LIMIT characters counted as UTF-16 code
 * units. Raw spellings stay with the caller; only logical paths drop
 * leading separators.
 */
import { byteToHex } from "../../kernel/byteToHex.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { BinaryReader } from "../binaryContainer.js";
import { malformedInput, truncatedInput } from "../parseFailure.js";
import {
  NUITKA_NAME_LIMIT,
  type NuitkaNameDialect,
} from "./NuitkaWireFormat.js";

export interface NuitkaDecodedName {
  readonly name: string;
  /** True when invalid source bytes were preserved via reversible \xNN. */
  readonly escaped: boolean;
  /** Exact source bytes as hex, always present. */
  readonly hex: string;
}

export interface NuitkaSafePath {
  readonly path: string;
  readonly safe: boolean;
  readonly reason: string | null;
}

const POSIX_NUL = Buffer.from([0]);
const WINDOWS_NUL = Buffer.from([0, 0]);

const ESCAPED_BYTE = /\\x([0-9a-f]{2})/g;

const decodeUtf8WithEscapes = (
  bytes: Buffer,
): { text: string; escaped: boolean } => {
  let text = "";
  let escaped = false;
  let index = 0;
  while (index < bytes.length) {
    const byte = bytes[index]!;
    let length = 0;
    let value = 0;
    if (byte < 0x80) {
      length = 1;
      value = byte;
    } else if (byte >= 0xc2 && byte <= 0xdf && index + 1 < bytes.length) {
      length = 2;
      value = byte & 0x1f;
    } else if (byte >= 0xe0 && byte <= 0xef && index + 2 < bytes.length) {
      length = 3;
      value = byte & 0x0f;
    } else if (byte >= 0xf0 && byte <= 0xf4 && index + 3 < bytes.length) {
      length = 4;
      value = byte & 0x07;
    }
    let continuation = length > 0;
    for (let offset = 1; offset < length; offset += 1) {
      const next = bytes[index + offset]!;
      if (next < 0x80 || next > 0xbf) continuation = false;
      else value = (value << 6) | (next & 0x3f);
    }
    const overlong =
      length === 2
        ? value < 0x80
        : length === 3
          ? value < 0x800
          : length === 4
            ? value < 0x10000
            : false;
    // Surrogates have no scalar encoding: their 3-byte spelling is CESU-8.
    const surrogate = length === 3 && value >= 0xd800 && value <= 0xdfff;
    if (!continuation || overlong || surrogate || value > 0x10ffff) {
      text += `\\x${byteToHex(byte)}`;
      escaped = true;
      index += 1;
      continue;
    }
    text += String.fromCodePoint(value);
    index += length;
  }
  return { text, escaped };
};

/** Both bytes of an unpaired UTF-16 code unit, so the escape stays reversible. */
const escapeUtf16Unit = (unit: number): string =>
  `\\x${byteToHex(unit >> 8)}\\x${byteToHex(unit & 0xff)}`;

const decodeUtf16LeWithEscapes = (
  bytes: Buffer,
): { text: string; escaped: boolean } => {
  let text = "";
  let escaped = false;
  let pendingHigh: number | null = null;
  const binaryReader = new BinaryReader(bytes, true, "nuitka member name");
  for (let index = 0; index + 1 < bytes.length; index += 2) {
    const unit = binaryReader.u16(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (pendingHigh !== null) {
        text += escapeUtf16Unit(pendingHigh);
        escaped = true;
      }
      pendingHigh = unit;
      continue;
    }
    if (pendingHigh !== null) {
      if (unit >= 0xdc00 && unit <= 0xdfff) {
        text += String.fromCodePoint(
          0x10000 + ((pendingHigh - 0xd800) << 10) + (unit - 0xdc00),
        );
        pendingHigh = null;
        continue;
      }
      // The pending high surrogate is unpaired: it is escaped, and the
      // current unit is then read on its own instead of being skipped.
      text += escapeUtf16Unit(pendingHigh);
      escaped = true;
      pendingHigh = null;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      text += escapeUtf16Unit(unit);
      escaped = true;
      continue;
    }
    text += String.fromCharCode(unit);
  }
  if (pendingHigh !== null) {
    text += escapeUtf16Unit(pendingHigh);
    escaped = true;
  }
  if (bytes.length % 2 !== 0) {
    text += `\\x${byteToHex(bytes[bytes.length - 1]!)}`;
    escaped = true;
  }
  return { text, escaped };
};

/** UTF-8 spends at most four bytes per character and UTF-16LE two code
 * units of two bytes, so no name past four bytes per limit character can
 * decode within the limit. */
const NAME_MAX_BYTES_PER_CHARACTER = 4;

export const decodeNuitkaName = (
  bytes: Buffer,
  dialect: NuitkaNameDialect,
): NuitkaDecodedName => {
  const terminator = dialect === "windows" ? WINDOWS_NUL : POSIX_NUL;
  const terminatorIndex = bytes.lastIndexOf(terminator);
  const aligned =
    dialect === "windows"
      ? terminatorIndex >= 0 && terminatorIndex % 2 === 0
      : terminatorIndex >= 0;
  if (!aligned || terminatorIndex !== bytes.length - terminator.length) {
    throw truncatedInput(
      "nuitka",
      `Nuitka member name is not NUL-terminated at ${dialect} dialect (${bytes.length} bytes)`,
      { field: "member name" },
    );
  }
  const content = bytes.subarray(0, terminatorIndex);
  // Decided by byte length first, so a name that cannot fit is refused
  // before a string of that size is ever built.
  if (content.length > NUITKA_NAME_LIMIT * NAME_MAX_BYTES_PER_CHARACTER)
    throw malformedInput(
      "nuitka",
      `Nuitka member name exceeds the 4096-character limit (${content.length} bytes before decoding)`,
      { field: "member name" },
    );
  const decoded =
    dialect === "windows"
      ? decodeUtf16LeWithEscapes(content)
      : decodeUtf8WithEscapes(content);
  if (decoded.text.length > NUITKA_NAME_LIMIT) {
    throw malformedInput(
      "nuitka",
      `Nuitka member name exceeds the 4096-character limit (${decoded.text.length} characters)`,
      { field: "member name" },
    );
  }
  return {
    name: decoded.text,
    escaped: decoded.escaped,
    hex: bytes.toString("hex"),
  };
};

const unescapeNameBytes = (name: string): Buffer => {
  const parts: Buffer[] = [];
  let cursor = 0;
  for (const match of name.matchAll(ESCAPED_BYTE)) {
    const start = match.index;
    if (start > cursor)
      parts.push(Buffer.from(name.slice(cursor, start), "utf8"));
    parts.push(Buffer.from([Number.parseInt(match[1]!, 16)]));
    cursor = start + match[0].length;
  }
  if (cursor < name.length) parts.push(Buffer.from(name.slice(cursor), "utf8"));
  return Buffer.concat(parts);
};

export const encodeNuitkaName = (
  name: string,
  dialect: NuitkaNameDialect,
): Buffer =>
  dialect === "windows"
    ? Buffer.concat([Buffer.from(name, "utf16le"), WINDOWS_NUL])
    : Buffer.concat([unescapeNameBytes(name), POSIX_NUL]);

export const splitNuitkaPath = (
  name: string,
  dialect: NuitkaNameDialect,
): readonly string[] =>
  dialect === "windows" ? name.split(/[\\/]/) : name.split("/");

const WINDOWS_DRIVE = /^[a-zA-Z]:$/;
const CONTAINS_ESCAPE = /\\x[0-9a-f]{2}/;

export const safeNuitkaLogicalPath = (
  name: string,
  dialect: NuitkaNameDialect,
  entryIndex: number,
): NuitkaSafePath => {
  const unsafe = (reason: string): NuitkaSafePath => ({
    path: `__nuitka_unsafe__/${entryIndex}-${sha256Hex(name, "utf8").slice(0, 8)}`,
    safe: true,
    reason,
  });

  if (CONTAINS_ESCAPE.test(name))
    return unsafe("name contains non-decodable byte escapes");

  const segments = splitNuitkaPath(name.normalize("NFC"), dialect);
  if (segments.some((segment) => segment === ".."))
    return unsafe("name contains a parent-directory component");
  if (
    dialect === "windows" &&
    segments.some((segment) => WINDOWS_DRIVE.test(segment))
  )
    return unsafe("name contains a drive component");

  // A single component behind one leading separator keeps its spelling; a
  // multi-segment absolute path escapes the container and is mapped away.
  const leadingSeparator =
    name.startsWith("/") || (dialect === "windows" && name.startsWith("\\"));
  if (
    leadingSeparator &&
    segments.filter((segment) => segment.length > 0).length > 1
  )
    return unsafe("name is an absolute path");

  const path = segments
    .filter((segment) => segment.length > 0 && segment !== ".")
    .join("/");
  if (path.length === 0) return unsafe("name has no usable path components");
  return { path, safe: true, reason: null };
};
