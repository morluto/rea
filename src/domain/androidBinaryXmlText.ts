/**
 * Turning AXML facts into XML text: `Res_value` rendering, XML-name and
 * character checks, and escaping that preserves every decoded character.
 */
import type { BinaryReader } from "./binaryContainer.js";
import { hex, malformed } from "./androidBinaryXmlFormat.js";
import type { StringPool } from "./androidBinaryXmlStrings.js";

/** `Res_value::dataType` values defined by `ResourceTypes.h`. */
const TYPE_NULL = 0x00;
const TYPE_REFERENCE = 0x01;
const TYPE_ATTRIBUTE = 0x02;
const TYPE_STRING = 0x03;
const TYPE_FLOAT = 0x04;
const TYPE_DIMENSION = 0x05;
const TYPE_FRACTION = 0x06;
const TYPE_DYNAMIC_REFERENCE = 0x07;
const TYPE_DYNAMIC_ATTRIBUTE = 0x08;
const TYPE_INT_DEC = 0x10;
const TYPE_INT_HEX = 0x11;
const TYPE_INT_BOOLEAN = 0x12;
const TYPE_FIRST_COLOR = 0x1c;
const TYPE_LAST_COLOR = 0x1f;

/** Complex-number units, in `COMPLEX_UNIT_*` order. */
const DIMENSION_UNITS = ["px", "dip", "sp", "pt", "in", "mm"] as const;
const FRACTION_UNITS = ["%", "%p"] as const;
/** Complex-number radix multipliers, in `COMPLEX_RADIX_*` order. */
const RADIX_MULTIPLIERS = [2 ** -8, 2 ** -15, 2 ** -23, 2 ** -31] as const;

/** XML 1.0 (Fifth Edition) `NameStartChar` without `:`. */
const NAME_START =
  "A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}";
const NAME_CHAR = `${NAME_START}\\-.0-9\\u00B7\\u0300-\\u036F\\u203F-\\u2040`;
/** A Namespaces in XML `NCName`: an XML name without a colon. */
const NC_NAME = new RegExp(`^[${NAME_START}][${NAME_CHAR}]*$`, "u");

export type XmlTextKind = "attribute" | "text";

const ESCAPES: Record<XmlTextKind, Readonly<Record<string, string>>> = {
  // Literal tab, line feed and carriage return in an attribute are
  // normalized to spaces by XML readers; character references keep them.
  attribute: {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "\t": "&#9;",
    "\n": "&#10;",
    "\r": "&#13;",
  },
  // XML readers turn a literal carriage return in text into a line feed.
  text: { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\r": "&#13;" },
};
const ESCAPE_PATTERNS: Record<XmlTextKind, RegExp> = {
  attribute: /[&<>"\t\n\r]/gu,
  text: /[&<>\r]/gu,
};

/** UTF-8 size of `value` once escaped, computed before the text is built. */
export const escapedByteLength = (value: string, kind: XmlTextKind): number => {
  let bytes = Buffer.byteLength(value, "utf8");
  for (const [character] of value.matchAll(ESCAPE_PATTERNS[kind]))
    bytes += (ESCAPES[kind][character]?.length ?? 1) - 1;
  return bytes;
};

export const escapeXml = (value: string, kind: XmlTextKind): string =>
  value.replace(
    ESCAPE_PATTERNS[kind],
    (character) => ESCAPES[kind][character] ?? character,
  );

export const isNcName = (value: string): boolean => NC_NAME.test(value);

/** Require an XML name without a colon, so a name cannot inject markup. */
export const requireNcName = (value: string, label: string): string => {
  if (!isNcName(value))
    throw malformed(
      `${label} ${JSON.stringify(value)} is not a valid XML name`,
      undefined,
      label,
    );
  return value;
};

/**
 * Require characters XML 1.0 can carry. Unpaired surrogates never reach
 * here: the string pool decodes strictly.
 */
export const requireXmlCharacters = (value: string, label: string): string => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const control =
      code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d;
    if (control || code === 0xfffe || code === 0xffff)
      throw malformed(
        `${label} contains U+${hex(code, 4).toUpperCase()}, which XML 1.0 cannot represent`,
        undefined,
        label,
      );
  }
  return value;
};

const renderComplex = (
  reader: BinaryReader,
  dataType: number,
  dataOffset: number,
): string | undefined => {
  const data = reader.u32(dataOffset);
  const units = dataType === TYPE_DIMENSION ? DIMENSION_UNITS : FRACTION_UNITS;
  const unit = units[data & 0xf];
  if (unit === undefined) return undefined;
  // The signed 24-bit mantissa sits above the radix and unit nibbles.
  const radix = RADIX_MULTIPLIERS[(data >>> 4) & 0x3] ?? 0;
  const value = (reader.i32(dataOffset) & ~0xff) * radix;
  return `${String(dataType === TYPE_FRACTION ? value * 100 : value)}${unit}`;
};

const renderReference = (
  dataType: number,
  data: number,
): string | undefined => {
  switch (dataType) {
    case TYPE_NULL:
      return data === 1 ? "@empty" : "@null";
    case TYPE_REFERENCE:
    case TYPE_DYNAMIC_REFERENCE:
      return data === 0 ? "@null" : `@0x${hex(data, 8)}`;
    case TYPE_ATTRIBUTE:
    case TYPE_DYNAMIC_ATTRIBUTE:
      return `?0x${hex(data, 8)}`;
    default:
      return undefined;
  }
};

/**
 * Render the 8-byte `Res_value` at `valueOffset`. A type `ResourceTypes.h`
 * does not define is rendered raw and returns `known: false`.
 */
export const renderValue = (
  reader: BinaryReader,
  pool: StringPool,
  valueOffset: number,
): { readonly text: string; readonly known: boolean } => {
  const dataType = reader.u8(valueOffset + 3);
  const dataOffset = valueOffset + 4;
  const data = reader.u32(dataOffset);
  let text = renderReference(dataType, data);
  if (text === undefined)
    switch (dataType) {
      case TYPE_STRING:
        text = pool.get(data, "attribute string value");
        break;
      case TYPE_FLOAT:
        text = String(reader.f32(dataOffset));
        break;
      case TYPE_DIMENSION:
      case TYPE_FRACTION:
        text = renderComplex(reader, dataType, dataOffset);
        break;
      case TYPE_INT_DEC:
        text = String(reader.i32(dataOffset));
        break;
      case TYPE_INT_HEX:
        text = `0x${hex(data, 8)}`;
        break;
      case TYPE_INT_BOOLEAN:
        text = data === 0 ? "false" : "true";
        break;
      default:
        if (dataType >= TYPE_FIRST_COLOR && dataType <= TYPE_LAST_COLOR)
          text = `#${hex(data, 8)}`;
    }
  return text === undefined
    ? { text: `(type 0x${hex(dataType, 2)})0x${hex(data, 8)}`, known: false }
    : { text, known: true };
};
