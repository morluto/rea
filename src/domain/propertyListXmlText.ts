import { ParseFailureError } from "./parseFailure.js";
import { byteOrderMarkEncoding } from "./textByteOrderMark.js";
import { decodeStrictUtf8, strictUtf8Decoder } from "./strictUtf8.js";

const XML_PLIST_FORMAT = "xml-plist";

/**
 * XML plist text that cannot be decoded. An unsupported encoding holds text
 * this decoder cannot read; invalid bytes and a contradicted declaration are
 * malformed.
 */
export class XmlPlistTextDecodeError extends ParseFailureError<
  "malformed" | "unsupported"
> {
  constructor(
    readonly reason:
      | "invalid-bytes"
      | "unsupported-encoding"
      | "encoding-mismatch",
    message: string,
    readonly declaredEncoding?: string,
    options?: ErrorOptions,
  ) {
    super(
      reason === "unsupported-encoding"
        ? {
            kind: "unsupported",
            format: XML_PLIST_FORMAT,
            detail: message,
            undecodedContent: true,
          }
        : { kind: "malformed", format: XML_PLIST_FORMAT, detail: message },
      options,
    );
    this.name = "XmlPlistTextDecodeError";
  }
}

const XML_PLIST_DECODERS = {
  "utf-8": strictUtf8Decoder("strip-signature"),
  "utf-16le": new TextDecoder("utf-16le", { fatal: true }),
  "utf-16be": new TextDecoder("utf-16be", { fatal: true }),
} as const;

/** Single-byte encodings a caller may admit in addition to UTF-8 and UTF-16. */
export type XmlSingleByteEncoding = "iso-8859-1";

const supportedEncodings = (
  singleByte: readonly XmlSingleByteEncoding[],
): string =>
  singleByte.includes("iso-8859-1")
    ? "Supported encodings are UTF-8, BOM-marked UTF-16 in either byte order, and declared ISO-8859-1."
    : "Supported encodings are UTF-8 and BOM-marked UTF-16 in either byte order.";

/**
 * Decode BOM-aware XML plist text and verify any declaration against its
 * bytes. A declared single-byte encoding is read only when the caller admits
 * it and no byte order mark contradicts it.
 */
export const decodeXmlPlistText = (
  bytes: Uint8Array,
  singleByte: readonly XmlSingleByteEncoding[] = [],
): string => {
  const marked = byteOrderMarkEncoding(bytes);
  if (marked === "utf-32")
    throw new XmlPlistTextDecodeError(
      "unsupported-encoding",
      `Unsupported XML encoding: UTF-32. ${supportedEncodings(singleByte)}`,
      "UTF-32",
    );
  const encoding = marked ?? "utf-8";
  // An ASCII declaration can identify a legacy encoding before its body is
  // incorrectly subjected to UTF-8 validation.
  const prolog = encoding === "utf-8" ? asciiXmlDeclaration(bytes) : undefined;
  const declaration =
    prolog === undefined ? undefined : declaredEncoding(prolog);
  if (
    declaration?.toLowerCase() === "iso-8859-1" &&
    singleByte.includes("iso-8859-1") &&
    !hasUtf8Signature(bytes)
  )
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString(
      "latin1",
    );
  if (prolog !== undefined)
    verifyEncodingDeclaration(declaration, encoding, singleByte);
  let text: string;
  try {
    text = XML_PLIST_DECODERS[encoding].decode(bytes);
  } catch (cause: unknown) {
    throw new XmlPlistTextDecodeError(
      "invalid-bytes",
      "XML text bytes are invalid for the detected encoding",
      undefined,
      { cause },
    );
  }
  if (prolog === undefined)
    verifyEncodingDeclaration(declaredEncoding(text), encoding, singleByte);
  return text;
};

const hasUtf8Signature = (bytes: Uint8Array): boolean =>
  bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;

const declaredEncoding = (text: string): string | undefined =>
  /^<\?xml\s[^?]*\bencoding\s*=\s*["']([^"']+)["']/u.exec(text)?.[1];

/** Only a complete ASCII XML declaration is interpretable before body decoding. */
const asciiXmlDeclaration = (bytes: Uint8Array): string | undefined => {
  const start = hasUtf8Signature(bytes) ? 3 : 0;
  if (
    bytes[start] !== 0x3c ||
    bytes[start + 1] !== 0x3f ||
    bytes[start + 2] !== 0x78 ||
    bytes[start + 3] !== 0x6d ||
    bytes[start + 4] !== 0x6c
  )
    return undefined;
  for (let index = start + 5; index < bytes.length; index += 1) {
    if (bytes[index]! > 0x7f) return undefined;
    if (bytes[index] === 0x3f && bytes[index + 1] === 0x3e)
      return decodeStrictUtf8(
        bytes.subarray(start, index + 2),
        "strip-signature",
      );
  }
  return undefined;
};

const verifyEncodingDeclaration = (
  declaration: string | undefined,
  encoding: string,
  singleByte: readonly XmlSingleByteEncoding[],
): void => {
  const declared = declaration?.toLowerCase();
  if (
    declared !== undefined &&
    ![
      "utf-8",
      "utf-16",
      "utf-16le",
      "utf-16be",
      ...(singleByte as readonly string[]),
    ].includes(declared)
  )
    throw new XmlPlistTextDecodeError(
      "unsupported-encoding",
      `Unsupported XML encoding declaration: ${declaration}. ${supportedEncodings(singleByte)}`,
      declaration,
    );
  if (
    declared !== undefined &&
    declared !== encoding &&
    !(encoding !== "utf-8" && declared === "utf-16")
  )
    throw new XmlPlistTextDecodeError(
      "encoding-mismatch",
      "XML encoding declaration disagrees with its bytes",
      declaration,
    );
};
