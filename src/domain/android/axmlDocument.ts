import { err, ok, type Result } from "../result.js";
import { BinaryReader } from "../binaryContainer.js";
import { Budget } from "../budget.js";
import { byteToHex } from "../../kernel/byteToHex.js";
import { decodeStrictUtf8 } from "../strictUtf8.js";
import {
  AXML_CHUNK_HEADER_BYTES,
  AXML_CHUNK_TYPE,
  AXML_HEADER_BYTES,
} from "../axmlFormat.js";
import type { ArtifactReaderLimitParameter } from "../artifactReaderLimits.js";
import type {
  RegionDecodeFailure,
  RegionDecoder,
} from "../firmware/regionDecoder.js";

/**
 * Android binary XML decoder: parses the ResXMLTree chunk stream (string
 * pool, resource map, element tree) and renders the deterministic XML text.
 * Names, values and structure come only from declared data; typed values are
 * rendered literally and unresolved resource references stay numeric.
 */
const CHUNK_STRING_POOL = 0x0001;
const CHUNK_RESOURCE_MAP = 0x0180;
const CHUNK_START_NAMESPACE = 0x0100;
const CHUNK_END_NAMESPACE = 0x0101;
const CHUNK_START_ELEMENT = 0x0102;
const CHUNK_END_ELEMENT = 0x0103;
const CHUNK_CDATA = 0x0104;

const STRING_POOL_UTF8 = 0x00000100;
export const NO_INDEX = 0xffffffff;
/** XML 1.0 forbids these characters anywhere in the projected text. */
export const FORBIDDEN_XML =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;
/**
 * Element names, attribute names and declared prefixes must be XML NCNames;
 * a colon can never appear because prefixes are tracked separately.
 */
const XML_NCNAME = /^[\p{L}_][\p{L}\p{N}\p{M}._·-]*$/u;
const ANDROID_NS_URI = "http://schemas.android.com/apk/res/android";
const ANDROID_ATTR_ID_MIN = 0x01010000;
const ANDROID_ATTR_ID_MAX = 0x0101ffff;
const XML_NS_URI = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NS_URI = "http://www.w3.org/2000/xmlns/";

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
const TYPE_INT_COLOR_ARGB8 = 0x1c;
const TYPE_INT_COLOR_RGB8 = 0x1d;
const TYPE_INT_COLOR_ARGB4 = 0x1e;
const TYPE_INT_COLOR_RGB4 = 0x1f;

const AXML_MAX_FILE_BYTES = 64 * 1024 * 1024;
const AXML_MAX_STRINGS = 0x40000;
const AXML_MAX_STRING_BYTES = 16 * 1024 * 1024;
const AXML_MAX_ELEMENTS = 0x40000;
const AXML_MAX_ATTRIBUTES = 0x100000;
const AXML_MAX_NAMESPACES = 0x8000;
const AXML_MAX_DEPTH = 4096;
const AXML_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

/** Resource admission for one decode; every bound is caller-adjustable. */
export interface AxmlDecodeLimits {
  readonly fileBytes: number;
  readonly strings: number;
  readonly stringBytes: number;
  readonly elements: number;
  readonly attributes: number;
  readonly namespaces: number;
  readonly depth: number;
  readonly outputBytes: number;
}

/** Built-in admission applied when neither caller nor configuration acts. */
export const DEFAULT_AXML_DECODE_LIMITS: AxmlDecodeLimits = {
  fileBytes: AXML_MAX_FILE_BYTES,
  strings: AXML_MAX_STRINGS,
  stringBytes: AXML_MAX_STRING_BYTES,
  elements: AXML_MAX_ELEMENTS,
  attributes: AXML_MAX_ATTRIBUTES,
  namespaces: AXML_MAX_NAMESPACES,
  depth: AXML_MAX_DEPTH,
  outputBytes: AXML_MAX_OUTPUT_BYTES,
};

/** Recovery instructions naming the adjustable control for one limit. */
const axmlRecovery = (parameter: string): string =>
  `Raise it through artifact_limits.axml.${parameter} on the next call.`;

const NODE_HEADER_BYTES = 16;
/** Fixed attrExt fields after the node header: ns, name and the six u16s. */
const ATTR_EXT_HEADER_BYTES = 20;
const ATTRIBUTE_BYTES = 20;

/**
 * AOSP Res_value complex radix multipliers, indexed by the data radix bits:
 * radix 0 keeps the mantissa integral, radix 3 scales it by 2^-23.
 */
const RADIX_MULTS = [1, 1 / (1 << 7), 1 / (1 << 15), 1 / (1 << 23)];
const DIMENSION_UNITS = ["px", "dip", "sp", "pt", "in", "mm"];
const FRACTION_UNITS = ["%", "%p"];

export interface ChunkHeader {
  readonly type: number;
  readonly headerSize: number;
  readonly size: number;
}

export interface AxmlDocumentImage {
  readonly metadata: {
    readonly string_count: number;
    readonly style_count: number;
    readonly utf8: boolean;
    readonly resource_map_count: number;
    readonly element_count: number;
    readonly attribute_count: number;
    readonly namespace_count: number;
    readonly declared_size: number;
  };
  /** The deterministic decoded XML text as UTF-8 bytes. */
  readonly xml: Uint8Array;
  /** Every declared chunk was walked to the declared document size. */
  readonly terminated: boolean;
  /** Carrier or chunk bytes exist that were never interpreted. */
  readonly unexamined: boolean;
  readonly limitations: readonly string[];
}

const formatFailure = (message: string): Result<never, RegionDecodeFailure> =>
  err({ kind: "malformed", message });

type AxmlLimitField =
  | "file_bytes"
  | "strings"
  | "string_bytes"
  | "elements"
  | "attributes"
  | "namespaces"
  | "depth"
  | "output_bytes";

const axmlLimitFailure = (
  field: AxmlLimitField,
  effective: number,
  unit: "bytes" | "count",
  boundary: NonNullable<RegionDecodeFailure["boundary"]>,
  message: string,
  required?: number,
): Result<never, RegionDecodeFailure> =>
  err({
    kind: "limit",
    message,
    boundary,
    readerLimit: {
      parameter: `artifact_limits.axml.${field}`,
      effective,
      unit,
      ...(required === undefined ? {} : { required }),
    },
  });

const poolLimitFailure = (
  parameter: ArtifactReaderLimitParameter | undefined,
  effective: number,
  unit: "bytes" | "count",
  message: string,
  required?: number,
): Result<never, RegionDecodeFailure> =>
  err({
    kind: "limit",
    message,
    boundary: "capacity",
    ...(parameter === undefined
      ? {}
      : {
          readerLimit: {
            parameter,
            effective,
            unit,
            ...(required === undefined ? {} : { required }),
          },
        }),
  });

const NO_PREFIX = "";

export class StringPool {
  readonly utf8: boolean;
  readonly styleCount: number;
  readonly #strings: string[];
  #ncNameValid: Uint8Array | undefined;

  private constructor(utf8: boolean, styleCount: number, strings: string[]) {
    this.utf8 = utf8;
    this.styleCount = styleCount;
    this.#strings = strings;
  }

  get count(): number {
    return this.#strings.length;
  }

  /** Undefined for the 0xFFFFFFFF no-index; null for an out-of-range index. */
  get(index: number): string | undefined | null {
    if (index === NO_INDEX) return undefined;
    return index < this.#strings.length ? (this.#strings[index] ?? null) : null;
  }

  /**
   * Memoized XML NCName check per pool index so repeated namespace or
   * element records referencing a long pool string scan it at most once.
   */
  isNcName(index: number): boolean {
    if (index === NO_INDEX || index >= this.#strings.length) return false;
    let cache = this.#ncNameValid;
    if (cache === undefined) {
      cache = new Uint8Array(this.#strings.length);
      this.#ncNameValid = cache;
    }
    const cached = cache[index]!;
    if (cached !== 0) return cached === 1;
    const valid = XML_NCNAME.test(this.#strings[index]!);
    cache[index] = valid ? 1 : 2;
    return valid;
  }

  static parse(
    reader: BinaryReader,
    base: number,
    header: ChunkHeader,
    bufferEnd: number,
    limits: {
      maxStrings?: number;
      maxStringBytes?: number;
      requireXmlChars?: boolean;
      stringsParameter?: ArtifactReaderLimitParameter;
      stringBytesParameter?: ArtifactReaderLimitParameter;
    } = {},
  ): Result<StringPool, RegionDecodeFailure> {
    if (header.headerSize < 28)
      return formatFailure(
        `string pool header ${header.headerSize} is below the fixed 28 bytes`,
      );
    const stringCount = reader.u32(base + 8);
    const styleCount = reader.u32(base + 12);
    const flags = reader.u32(base + 16);
    const stringsStart = reader.u32(base + 20);
    const stylesStart = reader.u32(base + 24);
    const maxStrings = limits.maxStrings ?? AXML_MAX_STRINGS;
    const maxStringBytes = limits.maxStringBytes ?? AXML_MAX_STRING_BYTES;
    if (stringCount > maxStrings)
      return poolLimitFailure(
        limits.stringsParameter,
        maxStrings,
        "count",
        `string pool declares ${stringCount} strings above the ${maxStrings} bound`,
        stringCount,
      );
    if (styleCount > stringCount)
      return formatFailure(
        `style count ${styleCount} exceeds string count ${stringCount}`,
      );
    // The offset table lists stringCount string offsets then styleCount
    // style offsets; string data must start past both.
    const offsetTableEnd =
      base + header.headerSize + (stringCount + styleCount) * 4;
    if (offsetTableEnd > base + header.size)
      return formatFailure(
        "string pool offset table extends past the chunk end",
      );
    const dataStart = base + stringsStart;
    const chunkEnd = base + header.size;
    const dataEnd = stylesStart !== 0 ? base + stylesStart : chunkEnd;
    if (
      dataStart < offsetTableEnd ||
      dataStart > dataEnd ||
      dataEnd > chunkEnd ||
      chunkEnd > bufferEnd
    )
      return formatFailure("string pool data lies outside the declared chunk");
    // Style offsets index into the styles region after the string data;
    // each must name a record inside that declared extent.
    if (styleCount > 0) {
      if (stylesStart === 0 || base + stylesStart <= dataStart)
        return formatFailure(
          "styles are declared but the styles region is absent",
        );
      // Style offsets are relative to the styles region itself, so the
      // first valid record carries offset zero.
      const stylesBytes = chunkEnd - (base + stylesStart);
      for (let i = 0; i < styleCount; i++) {
        const rel = reader.u32(
          base + header.headerSize + (stringCount + i) * 4,
        );
        if (rel >= stylesBytes)
          return formatFailure(
            `style ${i} offset points outside the styles region`,
          );
      }
    }
    const utf8 = (flags & STRING_POOL_UTF8) !== 0;
    const strings: string[] = new Array(stringCount);
    // Retained strings live as UTF-16; the ceiling counts heap bytes and is
    // charged from the declared unit count before any string materializes.
    const retained = new Budget(maxStringBytes);
    for (let i = 0; i < stringCount; i++) {
      const rel = reader.u32(base + header.headerSize + i * 4);
      const at = dataStart + rel;
      if (at >= dataEnd)
        return formatFailure(
          `string ${i} offset points outside the string data`,
        );
      const units = peekStringUnits(reader.bytes, at, dataEnd, utf8);
      if (units === undefined) return formatFailure(`string ${i} is truncated`);
      if (!retained.tryCharge(units * 2))
        return poolLimitFailure(
          limits.stringBytesParameter,
          maxStringBytes,
          "bytes",
          `string data exceeds the ${maxStringBytes}-byte bound`,
        );
      const decoded = utf8
        ? readUtf8String(reader.bytes, at, dataEnd)
        : readUtf16String(reader.bytes, at, dataEnd);
      if (decoded === undefined)
        return formatFailure(`string ${i} is truncated`);
      if (limits.requireXmlChars === true && FORBIDDEN_XML.test(decoded))
        return formatFailure(`string ${i} carries a character XML 1.0 forbids`);
      strings[i] = decoded;
    }
    return ok(new StringPool(utf8, styleCount, strings));
  }
}

const u16At = (bytes: Uint8Array, at: number): number =>
  bytes[at]! | (bytes[at + 1]! << 8);

/**
 * The declared length in UTF-16 code units without decoding the string, so
 * the retained-byte budget can fail before the text materializes.
 */
const peekStringUnits = (
  bytes: Uint8Array,
  at: number,
  end: number,
  utf8: boolean,
): number | undefined => {
  if (!utf8) {
    if (at + 2 > end) return undefined;
    const len = u16At(bytes, at);
    if ((len & 0x8000) === 0) return len;
    if (at + 4 > end) return undefined;
    return ((len & 0x7fff) << 16) | u16At(bytes, at + 2);
  }
  if (at >= end) return undefined;
  const first = bytes[at]!;
  if ((first & 0x80) === 0) return first;
  if (at + 1 >= end) return undefined;
  return ((first & 0x7f) << 8) | bytes[at + 1]!;
};

const readUtf16String = (
  bytes: Uint8Array,
  at: number,
  end: number,
): string | undefined => {
  if (at + 2 > end) return undefined;
  let len = u16At(bytes, at);
  let cursor = at + 2;
  if ((len & 0x8000) !== 0) {
    if (cursor + 2 > end) return undefined;
    len = ((len & 0x7fff) << 16) | u16At(bytes, cursor);
    cursor += 2;
  }
  if (cursor + len * 2 > end) return undefined;
  const bytesEnd = cursor + len * 2;
  // The required UTF-16 NUL must follow the declared characters.
  if (bytesEnd + 2 > end || u16At(bytes, bytesEnd) !== 0) return undefined;
  try {
    return new TextDecoder("utf-16le", {
      ignoreBOM: true,
      fatal: true,
    }).decode(bytes.subarray(cursor, bytesEnd));
  } catch {
    return undefined;
  }
};

const readUtf8String = (
  bytes: Uint8Array,
  at: number,
  end: number,
): string | undefined => {
  let cursor = at;
  if (cursor >= end) return undefined;
  // The first length spec (UTF-16 units) is skipped; the second counts bytes.
  let len16 = bytes[cursor]!;
  cursor += 1;
  if ((len16 & 0x80) !== 0) {
    if (cursor >= end) return undefined;
    len16 = ((len16 & 0x7f) << 8) | bytes[cursor]!;
    cursor += 1;
  }
  if (cursor >= end) return undefined;
  let len8 = bytes[cursor]!;
  cursor += 1;
  if ((len8 & 0x80) !== 0) {
    if (cursor >= end) return undefined;
    len8 = ((len8 & 0x7f) << 8) | bytes[cursor]!;
    cursor += 1;
  }
  if (cursor + len8 > end) return undefined;
  const bytesEnd = cursor + len8;
  // The required terminator must follow the declared bytes.
  if (bytesEnd >= end || bytes[bytesEnd] !== 0) return undefined;
  let decoded: string;
  try {
    decoded = decodeStrictUtf8(bytes.subarray(cursor, bytesEnd), "preserve");
  } catch {
    return undefined;
  }
  // The declared UTF-16 length must agree with the decoded text.
  if (decoded.length !== len16) return undefined;
  return decoded;
};

export const escapeXml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#13;");

export const escapeAttr = (text: string): string =>
  escapeXml(text)
    .replaceAll('"', "&quot;")
    .replaceAll("\t", "&#9;")
    .replaceAll("\n", "&#10;");

/** UTF-8 byte length of escapeXml(text), without materializing it. */
const escapedTextByteLength = (text: string): number => {
  let bytes = 0;
  for (const ch of text) {
    if (ch === "&") bytes += 5;
    else if (ch === "<" || ch === ">") bytes += 4;
    else if (ch === "\r") bytes += 5;
    else {
      const code = ch.codePointAt(0)!;
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    }
  }
  return bytes;
};

/** UTF-8 byte length of escapeAttr(text), without materializing it. */
export const escapedAttrByteLength = (text: string): number => {
  let bytes = 0;
  for (const ch of text) {
    if (ch === "&") bytes += 5;
    else if (ch === '"') bytes += 6;
    else if (ch === "<" || ch === ">" || ch === "\t") bytes += 4;
    else if (ch === "\n" || ch === "\r") bytes += 5;
    else {
      const code = ch.codePointAt(0)!;
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    }
  }
  return bytes;
};

export const hexRef = (data: number): string =>
  `0x${(data >>> 0).toString(16).padStart(8, "0")}`;

const complexToFloat = (data: number): number => {
  const mantissa = (data >> 8) & 0xffffff;
  const signed = (mantissa & 0x800000) !== 0 ? mantissa - 0x1000000 : mantissa;
  return signed * (RADIX_MULTS[(data >> 4) & 0x3] ?? 0);
};

export const renderTypedValue = (
  type: number,
  data: number,
  pool: StringPool,
): string | undefined => {
  switch (type) {
    case TYPE_NULL:
      return data === 1 ? "@empty" : "@null";
    case TYPE_STRING: {
      const value = pool.get(data);
      return value === undefined || value === null ? undefined : value;
    }
    case TYPE_REFERENCE:
    case TYPE_DYNAMIC_REFERENCE:
      return data === 0 ? "@null" : `@${hexRef(data)}`;
    case TYPE_ATTRIBUTE:
    case TYPE_DYNAMIC_ATTRIBUTE:
      return `?${hexRef(data)}`;
    case TYPE_FLOAT: {
      const f32 = new Float32Array(1);
      new Uint32Array(f32.buffer)[0] = data;
      return f32[0]!.toString();
    }
    case TYPE_DIMENSION: {
      const unit = DIMENSION_UNITS[data & 0xf];
      if (unit === undefined) return undefined;
      return `${complexToFloat(data)}${unit}`;
    }
    case TYPE_FRACTION: {
      const unit = FRACTION_UNITS[data & 0xf];
      if (unit === undefined) return undefined;
      return `${complexToFloat(data) * 100}${unit}`;
    }
    case TYPE_INT_DEC:
      return (data | 0).toString();
    case TYPE_INT_HEX:
      return hexRef(data);
    case TYPE_INT_BOOLEAN:
      return data === 0 ? "false" : "true";
    case TYPE_INT_COLOR_ARGB8:
      return `#${(data >>> 0).toString(16).padStart(8, "0")}`;
    case TYPE_INT_COLOR_RGB8:
      return `#${(data & 0xffffff).toString(16).padStart(6, "0")}`;
    case TYPE_INT_COLOR_ARGB4:
      // Compiled 4-bit colors carry expanded channels: each nibble lives in
      // the high half of its byte, so collapse 0xAARRGGBB back to #argb.
      return `#${(
        (((data >>> 28) & 0xf) << 12) |
        (((data >>> 20) & 0xf) << 8) |
        (((data >>> 12) & 0xf) << 4) |
        ((data >>> 4) & 0xf)
      )
        .toString(16)
        .padStart(4, "0")}`;
    case TYPE_INT_COLOR_RGB4:
      return `#${(
        (((data >>> 20) & 0xf) << 8) |
        (((data >>> 12) & 0xf) << 4) |
        ((data >>> 4) & 0xf)
      )
        .toString(16)
        .padStart(3, "0")}`;
    default:
      // Reserved and future types keep both the type code and the raw data.
      return `(type 0x${byteToHex(type)})${hexRef(data)}`;
  }
};

const formatError = (message: string): RegionDecodeFailure => ({
  kind: "malformed",
  message,
});

class BufferedAxmlDecoder implements RegionDecoder<AxmlDocumentImage> {
  #chunks: Uint8Array[] = [];
  #inputBudget: Budget;

  constructor(
    private readonly fileBytes: number,
    private readonly limits: AxmlDecodeLimits,
  ) {
    this.#inputBudget = new Budget(limits.fileBytes);
  }

  write(chunk: Uint8Array): Result<void, RegionDecodeFailure> {
    if (!this.#inputBudget.tryCharge(chunk.length))
      return axmlLimitFailure(
        "file_bytes",
        this.limits.fileBytes,
        "bytes",
        "file-size",
        `AXML input exceeds the ${this.limits.fileBytes}-byte bound. ` +
          axmlRecovery("file_bytes"),
      );
    this.#chunks.push(chunk.slice());
    return ok(undefined);
  }

  finish(): Result<AxmlDocumentImage, RegionDecodeFailure> {
    const bytes = new Uint8Array(this.#inputBudget.used);
    let at = 0;
    for (const part of this.#chunks) {
      bytes.set(part, at);
      at += part.length;
    }
    this.#chunks = [];
    if (bytes.length < AXML_HEADER_BYTES)
      return formatFailure("AXML document is shorter than the 8-byte header");
    const reader = new BinaryReader(
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length),
      true,
      "axml",
    );
    if (
      reader.u16(0) !== AXML_CHUNK_TYPE ||
      reader.u16(2) !== AXML_HEADER_BYTES
    )
      return formatFailure("missing RES_XML_TYPE header");
    const declaredSize = reader.u32(4);
    if (declaredSize < AXML_HEADER_BYTES)
      return formatFailure(
        `declared size ${declaredSize} is below the fixed header`,
      );
    const limitations: string[] = [];
    let documentEnd = declaredSize;
    if (declaredSize > bytes.length) {
      limitations.push(
        `document declares ${declaredSize} bytes; only ${bytes.length} were admitted`,
      );
      documentEnd = bytes.length;
    }

    const readChunk = (
      at: number,
    ): Result<ChunkHeader, RegionDecodeFailure> => {
      if (at + AXML_CHUNK_HEADER_BYTES > documentEnd)
        return formatFailure(`chunk header at ${at} is truncated`);
      const type = reader.u16(at);
      const headerSize = reader.u16(at + 2);
      const size = reader.u32(at + 4);
      if (headerSize < AXML_CHUNK_HEADER_BYTES || size < headerSize)
        return formatFailure(
          `chunk 0x${type.toString(16)} at ${at} has impossible header ${headerSize}/size ${size}`,
        );
      if (at + size > documentEnd)
        return formatFailure(
          `chunk 0x${type.toString(16)} at ${at} extends past the declared document`,
        );
      return ok({ type, headerSize, size });
    };

    const first = readChunk(AXML_HEADER_BYTES);
    if (!first.ok) return first;
    if (first.value.type !== CHUNK_STRING_POOL)
      return formatFailure(
        `first chunk is 0x${first.value.type.toString(16)}, not the string pool`,
      );
    const limits = this.limits;
    const poolResult = StringPool.parse(
      reader,
      AXML_HEADER_BYTES,
      first.value,
      documentEnd,
      {
        maxStrings: limits.strings,
        maxStringBytes: limits.stringBytes,
        requireXmlChars: true,
        stringsParameter: "artifact_limits.axml.strings",
        stringBytesParameter: "artifact_limits.axml.string_bytes",
      },
    );
    if (!poolResult.ok) return poolResult;
    const pool = poolResult.value;

    let cursor = AXML_HEADER_BYTES + first.value.size;
    let resourceMap: readonly number[] = [];
    let resourceMapCount = 0;
    let resourceMapDrops = 0;
    /** Global declaration order; END_NS removes the tail per AOSP. */
    const nsStack: { prefix: string; uri: string }[] = [];
    /** Active URI bindings per prefix; the tail is the current binding. */
    const nsByPrefix = new Map<string, string[]>();
    /** Active prefixes per URI; a set keeps removal linear. */
    const nsByUri = new Map<string, Set<string>>();
    /**
     * Declarations awaiting the next open tag, keyed by prefix so a rebind
     * before any element emits only the latest URI once.
     */
    const pendingNs = new Map<string, string>();
    /**
     * Bindings emitted into the output and still in scope; a declaration is
     * only re-emitted when the needed binding differs from this state. An
     * element's own `xmlns=""` reset is recorded as the empty URI.
     */
    const emittedNs = new Map<string, string>();
    /** Synthesized prefixes stay stable per URI across the document. */
    const synthNs = new Map<string, string>();
    let nsCount = 0;
    let elementCount = 0;
    let elementOrdinal = 0;
    let attributeCount = 0;
    let synthNsCount = 0;
    let androidSynthCount = 1;
    let rootSeen = false;
    let uninterpretedChunks = 0;
    const stack: {
      /** Local-name string value, compared by value at the end tag. */
      localName: string;
      /** Namespace URI string value; empty when the element has none. */
      nsUri: string;
      name: string;
      text: boolean;
      /** Direct text or comments forbid layout whitespace inside. */
      mixed: boolean;
      /** Inherited xml:space="preserve" forbids layout whitespace inside. */
      preserveSpace: boolean;
      /** Emitted bindings to undo when the element closes. */
      decls: { prefix: string; prior: string | undefined }[];
    }[] = [];
    const out: Uint8Array[] = [];
    const outputBudget = new Budget(limits.outputBytes);
    const encoder = new TextEncoder();
    const emit = (text: string): Result<void, RegionDecodeFailure> => {
      const encoded = encoder.encode(text);
      if (!outputBudget.tryCharge(encoded.length))
        return axmlLimitFailure(
          "output_bytes",
          limits.outputBytes,
          "bytes",
          "capacity",
          `decoded XML exceeds the ${limits.outputBytes}-byte bound. ` +
            axmlRecovery("output_bytes"),
        );
      out.push(encoded);
      return ok(undefined);
    };
    let pendingOpen = false;
    const flushOpen = (): Result<void, RegionDecodeFailure> => {
      if (pendingOpen) {
        const wrote = emit(">");
        if (!wrote.ok) return wrote;
        pendingOpen = false;
      }
      return ok(undefined);
    };

    /**
     * XML comments cannot contain `--` or end with `-`. Runs of dashes are
     * spaced apart and a trailing dash is padded; the declared text is
     * otherwise preserved without padding.
     */
    const sanitizeComment = (text: string): string => {
      let safe = text.replace(
        /-{2,}/g,
        (run) => "-".repeat(1) + " -".repeat(run.length - 1),
      );
      if (safe.endsWith("-")) safe = `${safe} `;
      return safe;
    };
    const wrapComment = (text: string): string =>
      `<!--${sanitizeComment(text)}-->`;

    const sanitizedCommentByteLength = (text: string): number => {
      let bytes = 7; // "<!--" + "-->"
      let prevDash = false;
      for (const ch of text) {
        if (ch === "-") {
          bytes += prevDash ? 2 : 1;
          prevDash = true;
        } else {
          prevDash = false;
          const code = ch.codePointAt(0)!;
          bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
        }
      }
      if (prevDash) bytes += 1;
      return bytes;
    };

    const emitComment = (
      lead: string,
      text: string,
    ): Result<void, RegionDecodeFailure> => {
      const nextBytes = lead.length + sanitizedCommentByteLength(text);
      if (!outputBudget.tryCharge(nextBytes))
        return axmlLimitFailure(
          "output_bytes",
          limits.outputBytes,
          "bytes",
          "capacity",
          `decoded XML exceeds the ${limits.outputBytes}-byte bound. ` +
            axmlRecovery("output_bytes"),
        );
      out.push(encoder.encode(`${lead}${wrapComment(text)}`));
      return ok(undefined);
    };

    /**
     * ResXMLTree_node carries an optional comment string index at base + 12;
     * emit it as an XML comment at the node's position, indented to `depth`.
     */
    const emitNodeComment = (
      base: number,
      depth: number,
    ): Result<void, RegionDecodeFailure> => {
      const index = reader.u32(base + 12);
      if (index === NO_INDEX) return ok(undefined);
      const text = pool.get(index);
      if (text === null || text === undefined)
        return err(formatError(`node comment index ${index} is invalid`));
      // Indentation inserts whitespace text; suppress it inside mixed
      // content or xml:space="preserve" so character data stays untouched.
      const parent = stack.at(-1);
      const lead =
        parent !== undefined &&
        (parent.text || parent.mixed || parent.preserveSpace)
          ? ""
          : `\n${"  ".repeat(depth)}`;
      return emitComment(lead, text);
    };

    /** Optional names: the absent index yields an empty prefix/name. */
    const nameOf = (index: number): Result<string, RegionDecodeFailure> => {
      const name = pool.get(index);
      if (name === undefined) return ok(NO_PREFIX);
      if (name === null)
        return err(
          formatError(`name index ${index} is outside the string pool`),
        );
      return ok(name);
    };

    /**
     * Required names: an absent, empty or non-NCName string cannot name an
     * element or attribute without corrupting the projected XML.
     */
    const requireName = (
      index: number,
    ): Result<string, RegionDecodeFailure> => {
      if (index === NO_INDEX)
        return err(formatError("a required name index is absent"));
      const name = nameOf(index);
      if (!name.ok) return name;
      if (!pool.isNcName(index))
        return err(formatError(`name index ${index} is not an XML NCName`));
      return name;
    };

    /**
     * An `android:` prefix inferred from the resource map or the canonical URI
     * needs a synthesized declaration once, on the element where it appears.
     */
    /**
     * An active binding for a URI. Elements accept the default binding first;
     * attributes cannot use it and take the first prefixed binding instead.
     */
    const bindingFor = (
      uri: string,
      forAttribute: boolean,
    ): string | undefined => {
      const bindings = nsByUri.get(uri);
      if (bindings === undefined) return undefined;
      if (!forAttribute && bindings.has(NO_PREFIX)) return "";
      for (const prefix of bindings) {
        if (prefix !== NO_PREFIX) return `${prefix}:`;
      }
      return forAttribute ? undefined : "";
    };

    /**
     * Queue `xmlns` text for the element currently being opened when the
     * output does not already carry the binding in scope.
     */
    const needDecl = (
      decls: Map<string, string>,
      prefix: string,
      uri: string,
    ): void => {
      if (emittedNs.get(prefix) !== uri) decls.set(prefix, uri);
    };

    /**
     * Whether a non-empty prefix can safely represent `uri` on the current tag
     * without colliding with queued, source-declared or in-scope bindings.
     */
    const isPrefixUsableFor = (
      decls: Map<string, string>,
      prefix: string,
      uri: string,
    ): boolean => {
      if (prefix === NO_PREFIX || prefix === "xml" || prefix === "xmlns")
        return false;
      if (decls.has(prefix)) return decls.get(prefix) === uri;
      const active = nsByPrefix.get(prefix);
      if (active !== undefined && active.at(-1) !== uri) return false;
      if (emittedNs.has(prefix) && emittedNs.get(prefix) !== uri) return false;
      return true;
    };

    /** An inferred `android:` prefix needs one synthesized declaration. */
    const inferAndroidPrefix = (
      decls: Map<string, string>,
      forAttribute = false,
    ): Result<string, RegionDecodeFailure> => {
      const binding = bindingFor(ANDROID_NS_URI, forAttribute);
      if (binding !== undefined) {
        const name = binding === "" ? NO_PREFIX : binding.slice(0, -1);
        needDecl(decls, name, ANDROID_NS_URI);
        return ok(binding);
      }
      // Reuse an already synthesized binding when it still belongs to the
      // Android URI in the current scope and tag declarations.
      const existing = synthNs.get(ANDROID_NS_URI);
      if (
        existing !== undefined &&
        isPrefixUsableFor(decls, existing, ANDROID_NS_URI)
      ) {
        needDecl(decls, existing, ANDROID_NS_URI);
        return ok(`${existing}:`);
      }
      // The preferred `android` prefix may already be bound to another URI
      // in scope; rebinding it here would silently change the expanded names
      // of elements using it, so fall back to an actually unused prefix.
      let prefix = "android";
      if (!isPrefixUsableFor(decls, prefix, ANDROID_NS_URI)) {
        prefix = `android${++androidSynthCount}`;
        while (!isPrefixUsableFor(decls, prefix, ANDROID_NS_URI))
          prefix = `android${++androidSynthCount}`;
      }
      synthNs.set(ANDROID_NS_URI, prefix);
      needDecl(decls, prefix, ANDROID_NS_URI);
      return ok(`${prefix}:`);
    };

    const prefixFor = (
      decls: Map<string, string>,
      nsIndex: number,
      forAttribute = false,
    ): Result<string, RegionDecodeFailure> => {
      if (nsIndex === NO_INDEX) return ok("");
      const uri = pool.get(nsIndex);
      if (uri === null || uri === undefined)
        return err(formatError(`namespace index ${nsIndex} is invalid`));
      const bound = bindingFor(uri, forAttribute);
      if (bound !== undefined) {
        const name = bound === "" ? NO_PREFIX : bound.slice(0, -1);
        needDecl(decls, name, uri);
        return ok(bound);
      }
      if (uri === ANDROID_NS_URI)
        return inferAndroidPrefix(decls, forAttribute);
      // The xml: prefix is predefined and needs no declaration.
      if (uri === XML_NS_URI) return ok("xml:");
      // XML Namespaces reserves the xmlns URI: it can never be bound, so a
      // name in it cannot be projected as a qualified XML name at all.
      if (uri === XMLNS_NS_URI)
        return err(formatError("a name uses the reserved xmlns namespace URI"));
      // A name in a URI-bound namespace with no usable binding needs a
      // synthesized prefix declared on the current element; attributes
      // cannot use the default namespace and elements without one would
      // lose their URI identity.
      const existing = synthNs.get(uri);
      if (existing !== undefined && isPrefixUsableFor(decls, existing, uri)) {
        needDecl(decls, existing, uri);
        return ok(`${existing}:`);
      }
      // The generated prefix must be actually unused: a document may have
      // declared `ns1` itself, or reserved a spec-defined prefix.
      let prefix = `ns${++synthNsCount}`;
      while (!isPrefixUsableFor(decls, prefix, uri))
        prefix = `ns${++synthNsCount}`;
      synthNs.set(uri, prefix);
      needDecl(decls, prefix, uri);
      return ok(`${prefix}:`);
    };

    // Pre-scan the deterministic chunk order for elements whose direct
    // content includes character data or node comments. Layout whitespace
    // inside such an element would join its text, so indentation decisions
    // need this knowledge before the text itself arrives. Malformed tails
    // end the scan early; the decoding pass reports them.
    const mixedElements = new Set<number>();
    {
      let scanOrdinal = 0;
      const scanFrames: number[] = [];
      let scan = cursor;
      while (scan < documentEnd) {
        const scanChunk = readChunk(scan);
        if (!scanChunk.ok) break;
        const sType = scanChunk.value.type;
        const sBase = scan;
        if (
          (sType === CHUNK_START_ELEMENT ||
            sType === CHUNK_END_ELEMENT ||
            sType === CHUNK_CDATA ||
            sType === CHUNK_START_NAMESPACE ||
            sType === CHUNK_END_NAMESPACE) &&
          scanChunk.value.headerSize >= NODE_HEADER_BYTES &&
          reader.u32(sBase + 12) !== NO_INDEX &&
          scanFrames.length > 0
        )
          mixedElements.add(scanFrames[scanFrames.length - 1]!);
        if (sType === CHUNK_START_ELEMENT) {
          // Past the depth or element admission the decoding pass rejects
          // the document anyway, so the scan must not retain further state
          // for it either.
          if (
            scanFrames.length >= limits.depth ||
            scanOrdinal >= limits.elements
          )
            break;
          scanFrames.push(scanOrdinal++);
        } else if (sType === CHUNK_END_ELEMENT) scanFrames.pop();
        else if (sType === CHUNK_CDATA && scanFrames.length > 0)
          mixedElements.add(scanFrames[scanFrames.length - 1]!);
        scan += scanChunk.value.size;
      }
    }

    let terminated = true;
    let sawStringPoolEnd = false;
    while (cursor < documentEnd) {
      const chunk = readChunk(cursor);
      if (!chunk.ok) {
        if (
          cursor + AXML_CHUNK_HEADER_BYTES > documentEnd &&
          declaredSize > bytes.length
        ) {
          terminated = false;
          break;
        }
        return chunk;
      }
      const { type, headerSize, size } = chunk.value;
      const base = cursor;
      const next = cursor + size;

      if (type === CHUNK_STRING_POOL)
        return formatFailure("duplicate string pool chunk");
      if (type === CHUNK_RESOURCE_MAP) {
        const count = (size - headerSize) / 4;
        if (!Number.isInteger(count))
          return formatFailure("resource map size is not a whole u32 count");
        // Entries are indexed by string index; anything beyond the pool
        // is unreachable, so only the addressable prefix is retained. Drop
        // counts are aggregated so repeated maps cannot grow limitations.
        const reachable = Math.min(count, pool.count);
        resourceMapDrops += count - reachable;
        const map = new Array<number>(reachable);
        for (let i = 0; i < reachable; i++)
          map[i] = reader.u32(base + headerSize + i * 4);
        resourceMap = map;
        resourceMapCount += count;
      } else if (type === CHUNK_START_NAMESPACE) {
        if (headerSize < NODE_HEADER_BYTES || size < NODE_HEADER_BYTES + 8)
          return formatFailure("namespace chunk is too small");
        const prefixIndex = reader.u32(base + NODE_HEADER_BYTES);
        const uriIndex = reader.u32(base + NODE_HEADER_BYTES + 4);
        const prefix = pool.get(prefixIndex);
        const uri = pool.get(uriIndex);
        if (prefix === null || uri === null || uri === undefined)
          return formatFailure("namespace declaration has invalid strings");
        const declaredPrefix = prefix ?? NO_PREFIX;
        // A prefix names a binding, so it obeys the same NCName rule as
        // element names; spec-reserved prefixes and URIs keep their fixed
        // counterparts. XML 1.0 forbids binding a nonempty prefix to "".
        if (declaredPrefix !== NO_PREFIX && !pool.isNcName(prefixIndex))
          return formatFailure("namespace prefix is not an XML NCName");
        if (declaredPrefix !== NO_PREFIX && uri === "")
          return formatFailure(
            "namespace declaration binds a nonempty prefix to an empty URI",
          );
        if (
          declaredPrefix === "xmlns" ||
          uri === XMLNS_NS_URI ||
          (declaredPrefix === "xml" && uri !== XML_NS_URI) ||
          (uri === XML_NS_URI && declaredPrefix !== "xml")
        )
          return formatFailure(
            "namespace declaration binds a reserved prefix or URI",
          );
        const flushed = flushOpen();
        if (!flushed.ok) return flushed;
        const noted = emitNodeComment(base, stack.length);
        if (!noted.ok) return noted;
        nsCount++;
        if (nsCount > limits.namespaces)
          return axmlLimitFailure(
            "namespaces",
            limits.namespaces,
            "count",
            "capacity",
            `namespace count exceeds the ${limits.namespaces} bound. ` +
              axmlRecovery("namespaces"),
          );
        // A rebinding shadows the prefix's older URI; keep both indexes in
        // sync so URI lookups never return a shadowed prefix.
        const uris = nsByPrefix.get(declaredPrefix);
        if (uris === undefined) nsByPrefix.set(declaredPrefix, [uri]);
        else {
          const shadowed = uris[uris.length - 1]!;
          const shadowSet = nsByUri.get(shadowed);
          if (shadowSet !== undefined) {
            shadowSet.delete(declaredPrefix);
            if (shadowSet.size === 0) nsByUri.delete(shadowed);
          }
          uris.push(uri);
        }
        const bound = nsByUri.get(uri);
        if (bound === undefined) nsByUri.set(uri, new Set([declaredPrefix]));
        else bound.add(declaredPrefix);
        nsStack.push({ prefix: declaredPrefix, uri });
        pendingNs.set(declaredPrefix, uri);
      } else if (type === CHUNK_END_NAMESPACE) {
        if (headerSize < NODE_HEADER_BYTES || size < NODE_HEADER_BYTES + 8)
          return formatFailure("end-namespace chunk is too small");
        const prefixIndex = reader.u32(base + NODE_HEADER_BYTES);
        const uriIndex = reader.u32(base + NODE_HEADER_BYTES + 4);
        const prefix = pool.get(prefixIndex);
        const uri = pool.get(uriIndex);
        if (prefix === null || uri === null || uri === undefined)
          return formatFailure("end-namespace has invalid strings");
        const ended = prefix ?? NO_PREFIX;
        const top = nsStack.at(-1);
        if (top === undefined || top.prefix !== ended || top.uri !== uri)
          return formatFailure(
            "end-namespace does not match the open declaration",
          );
        const flushed = flushOpen();
        if (!flushed.ok) return flushed;
        const noted = emitNodeComment(base, stack.length);
        if (!noted.ok) return noted;
        nsStack.pop();
        // A declaration whose scope closed before any element is dead; it
        // must not surface on the next open tag.
        pendingNs.delete(ended);
        const bound = nsByUri.get(uri);
        if (bound !== undefined) {
          bound.delete(ended);
          if (bound.size === 0) nsByUri.delete(uri);
        }
        const uris = nsByPrefix.get(ended);
        uris?.pop();
        const restored = uris?.at(-1);
        if (restored !== undefined) {
          // The shadowed outer binding of this prefix resumes.
          const list = nsByUri.get(restored);
          if (list === undefined) nsByUri.set(restored, new Set([ended]));
          else list.add(ended);
        }
        if (uris !== undefined && uris.length === 0) nsByPrefix.delete(ended);
      } else if (type === CHUNK_START_ELEMENT) {
        if (
          headerSize < NODE_HEADER_BYTES ||
          size < NODE_HEADER_BYTES + ATTR_EXT_HEADER_BYTES
        )
          return formatFailure("start-element chunk is too small");
        const nsIndex = reader.u32(base + NODE_HEADER_BYTES);
        const nameIndex = reader.u32(base + NODE_HEADER_BYTES + 4);
        const attrStart = reader.u16(base + NODE_HEADER_BYTES + 8);
        const attrSize = reader.u16(base + NODE_HEADER_BYTES + 10);
        const attrCount = reader.u16(base + NODE_HEADER_BYTES + 12);
        const nameResult = requireName(nameIndex);
        if (!nameResult.ok) return nameResult;
        if (attrStart < ATTR_EXT_HEADER_BYTES)
          return formatFailure(
            `attribute start ${attrStart} overlaps the ext header`,
          );
        if (attrSize < ATTRIBUTE_BYTES)
          return formatFailure(
            `attribute record size ${attrSize} is below ${ATTRIBUTE_BYTES}`,
          );
        if (base + NODE_HEADER_BYTES + attrStart + attrCount * attrSize > next)
          return formatFailure("attribute records extend past the chunk end");
        if (stack.length >= limits.depth)
          return axmlLimitFailure(
            "depth",
            limits.depth,
            "count",
            "capacity",
            `element depth exceeds the ${limits.depth} bound. ` +
              axmlRecovery("depth"),
          );
        if (stack.length === 0) {
          if (rootSeen)
            return formatFailure("document has a second root element");
          rootSeen = true;
        }
        elementCount++;
        if (elementCount > limits.elements)
          return axmlLimitFailure(
            "elements",
            limits.elements,
            "count",
            "capacity",
            `element count exceeds the ${limits.elements} bound. ` +
              axmlRecovery("elements"),
          );
        const flushed = flushOpen();
        if (!flushed.ok) return flushed;
        const noted = emitNodeComment(base, stack.length);
        if (!noted.ok) return noted;
        // Render attributes before the open tag so an inferred android:
        // prefix can still place its declaration inside the same tag. Every
        // binding the element and its attributes need is queued for this
        // tag's own xmlns output.
        const decls = new Map<string, string>();
        for (const [prefix, uri] of pendingNs) {
          // A pending default binding does not apply to a no-namespace
          // element; it stays queued for an element that uses it.
          if (prefix === NO_PREFIX && nsIndex === NO_INDEX) continue;
          needDecl(decls, prefix, uri);
        }
        for (const [prefix, uri] of [...pendingNs]) {
          // Drain every binding this element accounts for, whether it is
          // declared fresh on this tag or already satisfied by the output
          // scope; otherwise redundant bindings accumulate without bound.
          if (decls.get(prefix) === uri || emittedNs.get(prefix) === uri)
            pendingNs.delete(prefix);
        }
        const elemPrefix =
          nsIndex === NO_INDEX ? ok("") : prefixFor(decls, nsIndex);
        if (!elemPrefix.ok) return elemPrefix;
        // A no-namespace element under an emitted default binding resets it
        // or the projected text silently gains the parent's URI.
        if (
          nsIndex === NO_INDEX &&
          emittedNs.has(NO_PREFIX) &&
          emittedNs.get(NO_PREFIX) !== ""
        )
          decls.set(NO_PREFIX, "");
        // Attributes accumulate as text and encode once per element: one
        // Uint8Array per attribute would multiply object headers past the
        // byte budget the output already charges.
        const attrTexts: string[] = [];
        // Duplicate detection keys local names under one shared URI string
        // per namespace; repeating the URI per record would multiply heap.
        const seenAttrs = new Map<string, Set<string>>();
        let preserveSpace = stack.at(-1)?.preserveSpace ?? false;
        for (let i = 0; i < attrCount; i++) {
          const at = base + NODE_HEADER_BYTES + attrStart + i * attrSize;
          const aNs = reader.u32(at);
          const aNameIndex = reader.u32(at + 4);
          const rawIndex = reader.u32(at + 8);
          // The embedded Res_value carries its own size and reserved byte.
          if (reader.u16(at + 12) !== 8 || reader.bytes[at + 14] !== 0)
            return formatFailure(
              `attribute ${aNameIndex} value header is malformed`,
            );
          const aType = reader.bytes[at + 15]!;
          const aData = reader.u32(at + 16);
          const aName = requireName(aNameIndex);
          if (!aName.ok) return aName;
          const aUri = aNs === NO_INDEX ? "" : (pool.get(aNs) ?? undefined);
          if (aUri === undefined)
            return formatFailure(
              `attribute ${aNameIndex} namespace index is invalid`,
            );
          // An unqualified name the resource map carries into the Android
          // namespace expands identically to a URI-bound android: name, so
          // deduplication uses the final projected URI.
          const inferredAndroid =
            aNs === NO_INDEX &&
            aNameIndex < resourceMap.length &&
            resourceMap[aNameIndex]! >= ANDROID_ATTR_ID_MIN &&
            resourceMap[aNameIndex]! <= ANDROID_ATTR_ID_MAX;
          const expandedUri = inferredAndroid ? ANDROID_NS_URI : aUri;
          // Only an unprefixed emission can corrupt the document: bare
          // `xmlns` would read as a namespace declaration. A qualified
          // attribute whose local name happens to be `xmlns` (such as
          // `p:xmlns`) is an ordinary attribute and stays admissible;
          // local names cannot contain colons, so no prefixed emission can
          // spell a declaration. The reserved xmlns namespace URI itself
          // can never carry a projectable name.
          const emittedUnprefixed = aNs === NO_INDEX && !inferredAndroid;
          if (
            expandedUri === XMLNS_NS_URI ||
            (emittedUnprefixed &&
              (aName.value === "xmlns" || aName.value.startsWith("xmlns:")))
          )
            return formatFailure(
              `attribute ${aNameIndex} collides with namespace declarations`,
            );
          const siblings = seenAttrs.get(expandedUri);
          if (siblings?.has(aName.value) === true)
            return formatFailure(
              `attribute ${aNameIndex} expands to a duplicate name`,
            );
          if (siblings === undefined)
            seenAttrs.set(expandedUri, new Set([aName.value]));
          else siblings.add(aName.value);
          const aPrefix = inferredAndroid
            ? inferAndroidPrefix(decls, true)
            : prefixFor(decls, aNs, true);
          if (!aPrefix.ok) return aPrefix;
          if (rawIndex !== NO_INDEX && pool.get(rawIndex) === null)
            return formatFailure(
              `attribute ${aNameIndex} raw value index is invalid`,
            );
          const raw = pool.get(rawIndex);
          const value =
            raw !== undefined && raw !== null
              ? raw
              : renderTypedValue(aType, aData, pool);
          if (value === undefined)
            return formatFailure(
              `attribute ${aNameIndex} value cannot be rendered`,
            );
          if (expandedUri === XML_NS_URI && aName.value === "space") {
            if (value === "preserve") preserveSpace = true;
            else if (value === "default") preserveSpace = false;
          }
          attributeCount++;
          if (attributeCount > limits.attributes)
            return axmlLimitFailure(
              "attributes",
              limits.attributes,
              "count",
              "capacity",
              `attribute count exceeds the ${limits.attributes} bound. ` +
                axmlRecovery("attributes"),
            );
          // Budget the expanded text before materializing it: a reused
          // pool value must fail here, not after escaping multiplies it.
          const leader = ` ${aPrefix.value}${aName.value}="`;
          const nextBytes =
            encoder.encode(leader).length + escapedAttrByteLength(value) + 1;
          if (!outputBudget.tryCharge(nextBytes))
            return axmlLimitFailure(
              "output_bytes",
              limits.outputBytes,
              "bytes",
              "capacity",
              `decoded XML exceeds the ${limits.outputBytes}-byte bound. ` +
                axmlRecovery("output_bytes"),
            );
          attrTexts.push(`${leader}${escapeAttr(value)}"`);
        }
        const parent = stack.at(-1);
        const indent =
          parent === undefined ||
          parent.text ||
          parent.mixed ||
          parent.preserveSpace
            ? ""
            : `\n${"  ".repeat(stack.length)}`;
        const opened = emit(`${indent}<${elemPrefix.value}${nameResult.value}`);
        if (!opened.ok) return opened;
        const declUndo: { prefix: string; prior: string | undefined }[] = [];
        for (const [prefix, uri] of decls) {
          // Charge the escaped URI before materializing it, exactly like
          // attribute values.
          const nextBytes =
            9 +
            (prefix === NO_PREFIX ? 0 : escapedAttrByteLength(prefix) + 1) +
            escapedAttrByteLength(uri);
          if (!outputBudget.tryCharge(nextBytes))
            return axmlLimitFailure(
              "output_bytes",
              limits.outputBytes,
              "bytes",
              "capacity",
              `decoded XML exceeds the ${limits.outputBytes}-byte bound. ` +
                axmlRecovery("output_bytes"),
            );
          const attr =
            prefix === NO_PREFIX
              ? ` xmlns="${escapeAttr(uri)}"`
              : ` xmlns:${escapeAttr(prefix)}="${escapeAttr(uri)}"`;
          out.push(encoder.encode(attr));
          declUndo.push({ prefix, prior: emittedNs.get(prefix) });
          emittedNs.set(prefix, uri);
        }
        if (attrTexts.length > 0) out.push(encoder.encode(attrTexts.join("")));
        const elemNsUri =
          nsIndex === NO_INDEX ? "" : (pool.get(nsIndex) ?? undefined);
        if (elemNsUri === undefined)
          return formatFailure(`element namespace index ${nsIndex} is invalid`);
        stack.push({
          localName: nameResult.value,
          nsUri: elemNsUri,
          name: `${elemPrefix.value}${nameResult.value}`,
          text: false,
          mixed: mixedElements.has(elementOrdinal++),
          preserveSpace,
          decls: declUndo,
        });
        pendingOpen = true;
      } else if (type === CHUNK_END_ELEMENT) {
        if (headerSize < NODE_HEADER_BYTES || size < NODE_HEADER_BYTES + 8)
          return formatFailure("end-element chunk is too small");
        const nsIndex = reader.u32(base + NODE_HEADER_BYTES);
        const nameIndex = reader.u32(base + NODE_HEADER_BYTES + 4);
        const open = stack.pop();
        if (open === undefined)
          return formatFailure("end element without an open element");
        // Compare expanded names by value: a valid pool may carry duplicate
        // entries, so the matching end tag can reference a different index
        // for the same name or URI string.
        const endName = pool.get(nameIndex);
        if (endName === null || endName === undefined)
          return formatFailure(
            `end element name index ${nameIndex} is invalid`,
          );
        const endNsUri =
          nsIndex === NO_INDEX ? "" : (pool.get(nsIndex) ?? undefined);
        if (endNsUri === undefined)
          return formatFailure(
            `end element namespace index ${nsIndex} is invalid`,
          );
        if (open.localName !== endName)
          return formatFailure(
            `end element name does not match the open element`,
          );
        if (open.nsUri !== endNsUri)
          return formatFailure(
            `end element namespace does not match the open element`,
          );
        // Declarations emitted on the open tag leave the output scope here.
        for (const undo of open.decls.reverse()) {
          if (undo.prior === undefined) emittedNs.delete(undo.prefix);
          else emittedNs.set(undo.prefix, undo.prior);
        }
        const commentIndex = reader.u32(base + 12);
        if (commentIndex !== NO_INDEX) {
          const text = pool.get(commentIndex);
          if (text === null || text === undefined)
            return err(
              formatError(`node comment index ${commentIndex} is invalid`),
            );
          if (pendingOpen) {
            const wrote = emit(">");
            if (!wrote.ok) return wrote;
            pendingOpen = false;
            open.text = true;
          }
          const wrote = emitComment(
            open.text || open.mixed || open.preserveSpace
              ? ""
              : `\n${"  ".repeat(stack.length + 1)}`,
            text,
          );
          if (!wrote.ok) return wrote;
        }
        if (pendingOpen) {
          const wrote = emit("/>");
          if (!wrote.ok) return wrote;
          pendingOpen = false;
        } else if (open.text) {
          const wrote = emit(`</${open.name}>`);
          if (!wrote.ok) return wrote;
        } else {
          const lead =
            open.mixed || open.preserveSpace
              ? ""
              : `\n${"  ".repeat(stack.length)}`;
          const wrote = emit(`${lead}</${open.name}>`);
          if (!wrote.ok) return wrote;
        }
      } else if (type === CHUNK_CDATA) {
        // ResXMLTree_cdataExt carries the data index plus an 8-byte Res_value.
        if (headerSize < NODE_HEADER_BYTES || size < NODE_HEADER_BYTES + 12)
          return formatFailure("cdata chunk is too small");
        const valueAt = base + NODE_HEADER_BYTES + 4;
        if (reader.u16(valueAt) !== 8 || reader.bytes[valueAt + 2] !== 0)
          return formatFailure("cdata value header is malformed");
        const dataIndex = reader.u32(base + NODE_HEADER_BYTES);
        const text = pool.get(dataIndex);
        if (text === null || text === undefined)
          return formatFailure("cdata payload is not a string");
        const flushed = flushOpen();
        if (!flushed.ok) return flushed;
        const commentIndex = reader.u32(base + 12);
        if (commentIndex !== NO_INDEX) {
          const comment = pool.get(commentIndex);
          if (comment === null || comment === undefined)
            return err(
              formatError(`node comment index ${commentIndex} is invalid`),
            );
          const noted = emitComment("", comment);
          if (!noted.ok) return noted;
        }
        // Text preserves declared characters; no layout whitespace is added.
        // Outside the root only the four XML whitespace characters may pass.
        if (stack.length === 0 && /[^\t\n\r ]/.test(text))
          return formatFailure(
            "character data appears outside the root element",
          );
        // An empty record emits nothing; its zero-byte buffer would still
        // grow the retained output list.
        if (text.length > 0) {
          // Outside the root only ASCII whitespace may appear, and XML does
          // not recognize character references there: emit it literally rather
          // than spelling a carriage return as `&#13;`. Inside the root the
          // escaped form preserves declared characters through reparsing.
          // Charge the expanded UTF-8 size before materializing escaped text.
          const outsideRoot = stack.length === 0;
          const nextBytes = outsideRoot
            ? text.length
            : escapedTextByteLength(text);
          if (!outputBudget.tryCharge(nextBytes))
            return axmlLimitFailure(
              "output_bytes",
              limits.outputBytes,
              "bytes",
              "capacity",
              `decoded XML exceeds the ${limits.outputBytes}-byte bound. ` +
                axmlRecovery("output_bytes"),
            );
          const projected = outsideRoot ? text : escapeXml(text);
          out.push(encoder.encode(projected));
        }
        const top = stack.at(-1);
        if (top !== undefined) top.text = true;
      } else {
        // Unknown chunks are skipped inside the declared extent but were
        // never interpreted, so completeness cannot be claimed.
        uninterpretedChunks += 1;
      }
      cursor = next;
      sawStringPoolEnd = true;
    }

    if (!rootSeen) return formatFailure("document has no root element");
    if (stack.length > 0)
      return formatFailure("document ends with open elements");
    if (nsStack.length > 0)
      return formatFailure("document ends with open namespace scopes");
    if (cursor < documentEnd && declaredSize > bytes.length) terminated = false;
    if (!sawStringPoolEnd && first.value.size === 0)
      return formatFailure("string pool chunk is empty");
    if (resourceMapDrops !== 0)
      limitations.push(
        `resource maps declared ${resourceMapDrops} entries beyond the string pool; they were ignored`,
      );
    if (uninterpretedChunks !== 0)
      limitations.push(
        `${uninterpretedChunks} unrecognized chunks were skipped without interpretation`,
      );
    if (bytes.length > declaredSize)
      limitations.push(
        `${bytes.length - declaredSize} carrier bytes follow the declared document and were not examined`,
      );

    const trailing = emit("\n");
    if (!trailing.ok) return trailing;
    const xml = new Uint8Array(outputBudget.used);
    let offset = 0;
    for (const part of out) {
      xml.set(part, offset);
      offset += part.length;
    }
    return ok({
      metadata: {
        string_count: pool.count,
        style_count: pool.styleCount,
        utf8: pool.utf8,
        resource_map_count: resourceMapCount,
        element_count: elementCount,
        attribute_count: attributeCount,
        namespace_count: nsCount,
        declared_size: declaredSize,
      },
      xml,
      terminated: terminated && declaredSize <= bytes.length,
      unexamined: uninterpretedChunks !== 0 || bytes.length > declaredSize,
      limitations,
    });
  }
}

/**
 * Create a bounded buffered decoder for an admitted AXML carrier. The decoder
 * accumulates bytes up to the file bound and parses on finish.
 */
export const createAxmlDecoder = (
  fileBytes: number,
  limits: AxmlDecodeLimits = DEFAULT_AXML_DECODE_LIMITS,
): Result<RegionDecoder<AxmlDocumentImage>, RegionDecodeFailure> => {
  if (!Number.isSafeInteger(fileBytes) || fileBytes < 0)
    return err({ kind: "malformed", message: "invalid file size" });
  if (fileBytes > limits.fileBytes)
    return axmlLimitFailure(
      "file_bytes",
      limits.fileBytes,
      "bytes",
      "file-size",
      `AXML file ${fileBytes} exceeds the ${limits.fileBytes}-byte bound. ` +
        axmlRecovery("file_bytes"),
      fileBytes,
    );
  return ok(new BufferedAxmlDecoder(fileBytes, limits));
};
