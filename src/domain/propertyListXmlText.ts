import { ParseFailureError } from "./parseFailure.js";
import { byteOrderMarkEncoding } from "./textByteOrderMark.js";
import { decodeStrictUtf8, strictUtf8Decoder } from "./strictUtf8.js";

const XML_PLIST_FORMAT = "xml-plist";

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

type XmlSingleByteEncoding = "iso-8859-1";

interface XmlTextOptions {
  readonly singleByte?: readonly XmlSingleByteEncoding[];
  readonly allowBomlessUtf16?: boolean;
}

const XML_DECLARATION_START = [0x3c, 0x3f, 0x78, 0x6d, 0x6c] as const;

export const xmlDeclarationByteOrder = (
  bytes: Uint8Array,
): "utf-16le" | "utf-16be" | undefined => {
  if (bytes.length < XML_DECLARATION_START.length * 2) return undefined;
  if (
    XML_DECLARATION_START.every(
      (byte, i) => bytes[i * 2] === byte && bytes[i * 2 + 1] === 0,
    )
  )
    return "utf-16le";
  if (
    XML_DECLARATION_START.every(
      (byte, i) => bytes[i * 2] === 0 && bytes[i * 2 + 1] === byte,
    )
  )
    return "utf-16be";
  return undefined;
};

const supportedEncodings = ({
  singleByte = [],
  allowBomlessUtf16,
}: XmlTextOptions): string => {
  const utf16 = allowBomlessUtf16
    ? "BOM-marked UTF-16 or declared UTF-16LE/UTF-16BE"
    : "BOM-marked UTF-16 in either byte order";
  return singleByte.includes("iso-8859-1")
    ? `Supported encodings are UTF-8, ${utf16}, and declared ISO-8859-1.`
    : `Supported encodings are UTF-8 and ${utf16}.`;
};

export const decodeXmlPlistText = (
  bytes: Uint8Array,
  options: XmlTextOptions = {},
): string => {
  const { singleByte = [], allowBomlessUtf16 } = options;
  const marked = byteOrderMarkEncoding(bytes);
  if (marked === "utf-32")
    throw new XmlPlistTextDecodeError(
      "unsupported-encoding",
      `Unsupported XML encoding: UTF-32. ${supportedEncodings(options)}`,
      "UTF-32",
    );
  const unmarked =
    marked === null && allowBomlessUtf16
      ? xmlDeclarationByteOrder(bytes)
      : undefined;
  const encoding = marked ?? unmarked ?? "utf-8";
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
    verifyEncodingDeclaration(declaration, encoding, options);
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
  if (prolog === undefined) {
    const declaration = declaredEncoding(text);
    verifyEncodingDeclaration(declaration, encoding, options);
    if (unmarked !== undefined && declaration?.toLowerCase() !== unmarked)
      throw new XmlPlistTextDecodeError(
        "encoding-mismatch",
        "XML without a BOM must declare its detected UTF-16 byte order",
      );
  }
  return text;
};

const hasUtf8Signature = (bytes: Uint8Array): boolean =>
  bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;

const declaredEncoding = (text: string): string | undefined =>
  /^<\?xml\s[^?]*\bencoding\s*=\s*["']([^"']+)["']/u.exec(text)?.[1];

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
  options: XmlTextOptions,
): void => {
  const declared = declaration?.toLowerCase();
  if (
    declared !== undefined &&
    ![
      "utf-8",
      "utf-16",
      "utf-16le",
      "utf-16be",
      ...((options.singleByte ?? []) as readonly string[]),
    ].includes(declared)
  )
    throw new XmlPlistTextDecodeError(
      "unsupported-encoding",
      `Unsupported XML encoding declaration: ${declaration}. ${supportedEncodings(options)}`,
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
