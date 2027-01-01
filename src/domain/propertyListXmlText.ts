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

const XML_DECLARATION_START = "<?xml";
const UTF16_DECLARATIONS = {
  "utf-16le": Buffer.from(XML_DECLARATION_START, "utf16le"),
  "utf-16be": Buffer.from(XML_DECLARATION_START, "utf16le").swap16(),
} as const;

export const utf16XmlDeclarationStart = (
  bytes: Uint8Array,
): "utf-16le" | "utf-16be" | "partial" | undefined => {
  if (bytes.length === 0) return undefined;
  const order = bytes[0] === 0 ? "utf-16be" : "utf-16le";
  const prefix = UTF16_DECLARATIONS[order];
  const length = Math.min(bytes.length, prefix.length);
  if (prefix.compare(bytes, 0, length, 0, length) !== 0) return undefined;
  return length === prefix.length ? order : "partial";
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

type XmlTextEncoding =
  | { readonly source: "default"; readonly encoding: "utf-8" }
  | {
      readonly source: "mark" | "declaration";
      readonly encoding: "utf-16le" | "utf-16be";
    };

const detectXmlEncoding = (
  bytes: Uint8Array,
  options: XmlTextOptions,
): XmlTextEncoding => {
  const marked = byteOrderMarkEncoding(bytes);
  if (marked === "utf-32")
    throw new XmlPlistTextDecodeError(
      "unsupported-encoding",
      `Unsupported XML encoding: UTF-32. ${supportedEncodings(options)}`,
      "UTF-32",
    );
  if (marked !== null) return { source: "mark", encoding: marked };
  if (options.allowBomlessUtf16) {
    const order = utf16XmlDeclarationStart(bytes);
    if (order === "utf-16le" || order === "utf-16be")
      return { source: "declaration", encoding: order };
  }
  return { source: "default", encoding: "utf-8" };
};

export const decodeXmlPlistText = (
  bytes: Uint8Array,
  options: XmlTextOptions = {},
): string => {
  const detected = detectXmlEncoding(bytes, options);
  const { encoding } = detected;
  const prolog = encoding === "utf-8" ? asciiXmlDeclaration(bytes) : undefined;
  const declaration =
    prolog === undefined ? undefined : declaredEncoding(prolog);
  if (
    declaration?.toLowerCase() === "iso-8859-1" &&
    options.singleByte?.includes("iso-8859-1") &&
    !hasUtf8Signature(bytes)
  )
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString(
      "latin1",
    );
  if (prolog !== undefined)
    verifyEncodingDeclaration(declaration, detected, options);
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
    verifyEncodingDeclaration(declaredEncoding(text), detected, options);
  return text;
};

const hasUtf8Signature = (bytes: Uint8Array): boolean =>
  bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;

const declaredEncoding = (text: string): string | undefined =>
  /^<\?xml\s[^?]*\bencoding\s*=\s*["']([^"']+)["']/u.exec(text)?.[1];

const asciiXmlDeclaration = (bytes: Uint8Array): string | undefined => {
  const start = hasUtf8Signature(bytes) ? 3 : 0;
  for (let i = 0; i < XML_DECLARATION_START.length; i += 1)
    if (bytes[start + i] !== XML_DECLARATION_START.charCodeAt(i))
      return undefined;
  for (
    let index = start + XML_DECLARATION_START.length;
    index < bytes.length;
    index += 1
  ) {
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
  { source, encoding }: XmlTextEncoding,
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
      ...(options.singleByte ?? []),
    ].includes(declared)
  )
    throw new XmlPlistTextDecodeError(
      "unsupported-encoding",
      `Unsupported XML encoding declaration: ${declaration}. ${supportedEncodings(options)}`,
      declaration,
    );
  if (source === "declaration" && declared !== encoding)
    throw new XmlPlistTextDecodeError(
      "encoding-mismatch",
      "XML without a BOM must declare its detected UTF-16 byte order",
      declaration,
    );
  if (
    declared !== undefined &&
    declared !== encoding &&
    !(source === "mark" && declared === "utf-16")
  )
    throw new XmlPlistTextDecodeError(
      "encoding-mismatch",
      "XML encoding declaration disagrees with its bytes",
      declaration,
    );
};
