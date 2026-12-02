import { malformedInput, unsupportedInput } from "../domain/parseFailure.js";
import { byteOrderMarkEncoding } from "../domain/textByteOrderMark.js";
import { MAVEN_GRADLE_METADATA_FORMAT } from "./MavenGradleMetadata.errors.js";

/**
 * Decode a Maven POM in the encoding its XML declaration names.
 *
 * Returns null when the bytes should stay on the strict UTF-8 reader:
 * Gradle module metadata, a POM with no declaration, and a POM declared as
 * UTF-8. That reader also owns the UTF-8 byte-order-mark policy.
 *
 * ISO-8859-1 is IANA Latin-1. `TextDecoder` treats that label as
 * windows-1252 and would rewrite bytes 0x80-0x9F.
 */
export const decodeMavenPomXml = (bytes: Uint8Array): string | null => {
  const marked = byteOrderMarkEncoding(bytes);
  if (marked === "utf-16le" || marked === "utf-16be")
    return utf16MarkedPom(bytes, marked);
  const guessed = marked === null ? utf16XmlGuess(bytes) : null;
  if (guessed !== null) return utf16GuessedPom(bytes, guessed);
  return asciiCompatiblePom(bytes);
};

const UTF8_LABELS: ReadonlySet<string> = new Set(["utf-8", "utf8"]);
const UTF16_LABELS: ReadonlySet<string> = new Set([
  "utf-16",
  "utf-16le",
  "utf-16be",
]);
/**
 * IANA and Java names for ISO-8859-1. WHATWG aliases these to windows-1252,
 * so they must not be handed to `TextDecoder`.
 */
const LATIN1_LABELS: ReadonlySet<string> = new Set([
  "iso-8859-1",
  "iso8859-1",
  "iso88591",
  "iso-ir-100",
  "latin1",
  "latin-1",
  "l1",
  "ibm819",
  "ibm-819",
  "cp819",
  "csisolatin1",
  "8859-1",
]);
/** Java US-ASCII names that WHATWG also aliases to windows-1252. */
const ASCII_LABELS: ReadonlySet<string> = new Set([
  "ascii",
  "us-ascii",
  "ansi-x3.4-1968",
  "ansi-x3.4-1986",
  "iso-ir-6",
  "iso646-us",
  "csascii",
  "cp367",
  "ibm367",
]);

const ENCODING_DECL =
  /(?:^|\s)encoding\s*=\s*(?:"([A-Za-z][A-Za-z0-9._-]*)"|'([A-Za-z][A-Za-z0-9._-]*)')/u;

const normalizeEncoding = (name: string): string =>
  name.toLowerCase().replaceAll("_", "-");

const encodingName = (prolog: string): string | undefined => {
  if (!prolog.startsWith("<?xml")) return undefined;
  const end = prolog.indexOf("?>");
  const declaration = end < 0 ? prolog : prolog.slice(0, end);
  const match = ENCODING_DECL.exec(declaration);
  return match?.[1] ?? match?.[2];
};

const encodingMismatch = (declared: string) =>
  malformedInput(
    MAVEN_GRADLE_METADATA_FORMAT,
    `Maven POM encoding declaration ${declared} disagrees with its bytes.`,
  );

const illegalEncoding = (declared: string, cause?: unknown) =>
  malformedInput(
    MAVEN_GRADLE_METADATA_FORMAT,
    `Selected file is not valid ${declared}.`,
    cause === undefined ? {} : { cause },
  );

const unsupportedEncoding = (declared: string) =>
  unsupportedInput(
    MAVEN_GRADLE_METADATA_FORMAT,
    `Maven POM declares XML encoding ${declared}, which this reader cannot decode.`,
    { undecodedContent: true },
  );

const latin1Text = (bytes: Uint8Array): string =>
  (Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)).toString("latin1");

const hasUtf8Bom = (bytes: Uint8Array): boolean =>
  bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;

const startsWithBytes = (
  bytes: Uint8Array,
  start: number,
  prefix: readonly number[],
): boolean =>
  start + prefix.length <= bytes.length &&
  prefix.every((byte, index) => bytes[start + index] === byte);

const asciiXmlEncoding = (
  bytes: Uint8Array,
  start: number,
): string | undefined => {
  if (!startsWithBytes(bytes, start, [0x3c, 0x3f, 0x78, 0x6d, 0x6c]))
    return undefined;
  for (let index = start + 5; index + 1 < bytes.length; index += 1) {
    const byte = bytes[index]!;
    if (byte > 0x7f) return undefined;
    if (byte === 0x3f && bytes[index + 1] === 0x3e)
      return encodingName(latin1Text(bytes.subarray(start, index + 2)));
  }
  return undefined;
};

const textDecoderLabel = (label: string): string | undefined => {
  try {
    return new TextDecoder(label).encoding;
  } catch {
    return undefined;
  }
};

const decodeDeclared = (
  bytes: Uint8Array,
  declared: string,
  label: string,
): string => {
  if (LATIN1_LABELS.has(label)) return latin1Text(bytes);
  if (ASCII_LABELS.has(label)) {
    for (const byte of bytes) {
      if (byte > 0x7f) throw illegalEncoding(declared);
    }
    return latin1Text(bytes);
  }
  const decoderLabel = textDecoderLabel(label);
  if (decoderLabel === undefined) throw unsupportedEncoding(declared);
  try {
    return new TextDecoder(decoderLabel, { fatal: true }).decode(bytes);
  } catch (cause) {
    throw illegalEncoding(declared, cause);
  }
};

const asciiCompatiblePom = (bytes: Uint8Array): string | null => {
  const bom = hasUtf8Bom(bytes);
  const declared = asciiXmlEncoding(bytes, bom ? 3 : 0);
  if (declared === undefined) return null;
  const label = normalizeEncoding(declared);
  if (bom && !UTF8_LABELS.has(label)) throw encodingMismatch(declared);
  if (UTF8_LABELS.has(label)) return null;
  // The prolog is single-byte text, so a UTF-16 declaration cannot be true.
  if (UTF16_LABELS.has(label)) throw encodingMismatch(declared);
  return decodeDeclared(bytes, declared, label);
};

const utf16Code = (
  bytes: Uint8Array,
  index: number,
  encoding: "utf-16le" | "utf-16be",
): number =>
  encoding === "utf-16le"
    ? bytes[index]! + bytes[index + 1]! * 0x100
    : bytes[index]! * 0x100 + bytes[index + 1]!;

const utf16XmlGuess = (bytes: Uint8Array): "utf-16le" | "utf-16be" | null => {
  if (
    startsWithBytes(bytes, 0, [0x3c, 0x00, 0x3f, 0x00, 0x78, 0x00, 0x6d, 0x00])
  )
    return "utf-16le";
  if (
    startsWithBytes(bytes, 0, [0x00, 0x3c, 0x00, 0x3f, 0x00, 0x78, 0x00, 0x6d])
  )
    return "utf-16be";
  return null;
};

const decodeUtf16 = (
  bytes: Uint8Array,
  encoding: "utf-16le" | "utf-16be",
): string | null => {
  try {
    // The default BOM policy strips one leading mark, so the declaration
    // stays at the start of the string the XML parser reads.
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};

/** An XML declaration is ASCII. Stop at the first non-ASCII unit or `?>`. */
const utf16Prolog = (
  bytes: Uint8Array,
  encoding: "utf-16le" | "utf-16be",
  offset: number,
): string | undefined => {
  for (let index = offset; index + 3 < bytes.length; index += 2) {
    const code = utf16Code(bytes, index, encoding);
    if (code > 0x7f) return undefined;
    if (code === 0x3f && utf16Code(bytes, index + 2, encoding) === 0x3e) {
      return (
        decodeUtf16(bytes.subarray(offset, index + 4), encoding) ?? undefined
      );
    }
  }
  return undefined;
};

const utf16Agrees = (
  declared: string,
  encoding: "utf-16le" | "utf-16be",
): boolean => {
  const label = normalizeEncoding(declared);
  return label === "utf-16" || label === encoding;
};

const isUtf16Space = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;

const utf16StartsLikeXml = (
  bytes: Uint8Array,
  encoding: "utf-16le" | "utf-16be",
  offset: number,
): boolean => {
  for (let index = offset; index + 1 < bytes.length; index += 2) {
    const code = utf16Code(bytes, index, encoding);
    if (isUtf16Space(code)) continue;
    return code === 0x3c;
  }
  return false;
};

const utf16MarkedPom = (
  bytes: Uint8Array,
  encoding: "utf-16le" | "utf-16be",
): string | null => {
  if (!utf16StartsLikeXml(bytes, encoding, 2)) return null;
  const declared = encodingName(utf16Prolog(bytes, encoding, 2) ?? "");
  if (declared !== undefined && !utf16Agrees(declared, encoding))
    throw encodingMismatch(declared);
  const text = decodeUtf16(bytes, encoding);
  if (text === null) throw illegalEncoding(declared ?? "UTF-16");
  return text;
};

const utf16GuessedPom = (
  bytes: Uint8Array,
  encoding: "utf-16le" | "utf-16be",
): string | null => {
  const declared = encodingName(utf16Prolog(bytes, encoding, 0) ?? "");
  // Without a mark or a declaration, XML's default is UTF-8. Maven's file
  // reader does the same, so this stays on the strict UTF-8 path.
  if (declared === undefined) return null;
  if (!utf16Agrees(declared, encoding)) throw encodingMismatch(declared);
  const text = decodeUtf16(bytes, encoding);
  if (text === null) throw illegalEncoding(declared);
  return text;
};
