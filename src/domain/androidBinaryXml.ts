/**
 * Android binary XML (AXML): the compiled form of `AndroidManifest.xml` and
 * `res/**.xml` documents inside an APK. This module is the only place AXML
 * bytes are interpreted.
 *
 * Layout source: AOSP `frameworks/base/libs/androidfw/include/androidfw/ResourceTypes.h`
 * (`ResChunk_header`, `ResStringPool_header`, `ResXMLTree_node`,
 * `ResXMLTree_attrExt`, `ResXMLTree_attribute`, `Res_value`). Every number is
 * little-endian. A document is one `RES_XML_TYPE` chunk whose body is a chain
 * of child chunks: a string pool, an optional resource-id map, then namespace,
 * element and character-data records in document order.
 */
import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import { Budget } from "./budget.js";
import type { RegionDecodeFailure } from "./firmware/regionDecoder.js";
import { decodeLimit, ParseFailureError } from "./parseFailure.js";
import { err, ok, type Result } from "./result.js";
import { decodeStrictUtf8 } from "./strictUtf8.js";

const FORMAT = "android-binary-xml";
/** The shared decoded-output allowance this decoder charges. */
const EXPANDED_BYTES_LIMIT = "artifact_limits.expanded_bytes";

const CHUNK_HEADER_BYTES = 8;
const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_TYPE = 0x0003;
const RES_XML_START_NAMESPACE_TYPE = 0x0100;
const RES_XML_END_NAMESPACE_TYPE = 0x0101;
const RES_XML_START_ELEMENT_TYPE = 0x0102;
const RES_XML_END_ELEMENT_TYPE = 0x0103;
const RES_XML_CDATA_TYPE = 0x0104;
const RES_XML_RESOURCE_MAP_TYPE = 0x0180;

/** `ResStringPool_header`: chunk header plus five u32 fields. */
const STRING_POOL_HEADER_BYTES = 0x1c;
/** `ResXMLTree_node`: chunk header plus line number and comment index. */
const XML_NODE_HEADER_BYTES = 0x10;
/** `ResXMLTree_attrExt`: ns, name, then six u16 fields. */
const ATTRIBUTE_EXTENSION_BYTES = 20;
/** `ResXMLTree_attribute`: ns, name, rawValue, then an 8-byte `Res_value`. */
const ATTRIBUTE_BYTES = 20;
const UTF8_FLAG = 0x100;
/** A string reference that names no string. */
const NO_ENTRY = 0xffffffff;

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

/** `Res_value` complex-number units, in `COMPLEX_UNIT_*` order. */
const DIMENSION_UNITS = ["px", "dip", "sp", "pt", "in", "mm"] as const;
const FRACTION_UNITS = ["%", "%p"] as const;
/** `Res_value` complex radix multipliers, in `COMPLEX_RADIX_*` order. */
const RADIX_MULTIPLIERS = [2 ** -8, 2 ** -15, 2 ** -23, 2 ** -31] as const;

const XML_DECLARATION = '<?xml version="1.0" encoding="utf-8"?>\n';
const INDENT = "    ";

/** Header facts and record counts of one decoded document. */
export interface AndroidBinaryXmlFacts {
  /** Size declared by the root `RES_XML_TYPE` chunk header. */
  readonly declaredBytes: number;
  /** Bytes after the declared document; aapt2 writes none. */
  readonly trailingBytes: number;
  readonly stringCount: number;
  readonly styleCount: number;
  readonly stringEncoding: "utf-8" | "utf-16";
  readonly resourceIdCount: number;
  readonly namespaceCount: number;
  readonly elementCount: number;
  readonly attributeCount: number;
  readonly characterDataCount: number;
  readonly maximumDepth: number;
  /** Child chunks of a type this reader does not interpret; skipped whole. */
  readonly skippedChunkCount: number;
  /** Attribute values whose `Res_value` type is not defined above; rendered raw. */
  readonly unknownValueTypeCount: number;
  /** Attributes with an empty name, rendered by resource id instead. */
  readonly namelessAttributeCount: number;
  /** Attributes or elements whose namespace URI has no in-scope prefix. */
  readonly unboundNamespaceCount: number;
}

export interface AndroidBinaryXmlDocument {
  readonly facts: AndroidBinaryXmlFacts;
  /** The decoded document as UTF-8 XML text. */
  readonly xml: Uint8Array;
}

/**
 * Whether these leading bytes start an AXML document: a `RES_XML_TYPE` chunk
 * with the 8-byte header aapt2 writes, followed by a string pool chunk.
 */
export const isAndroidBinaryXml = (prefix: Uint8Array): boolean =>
  prefix.length >= 10 &&
  prefix[0] === 0x03 &&
  prefix[1] === 0x00 &&
  prefix[2] === 0x08 &&
  prefix[3] === 0x00 &&
  prefix[8] === 0x01 &&
  prefix[9] === 0x00;

interface ChunkHeader {
  readonly offset: number;
  readonly type: number;
  readonly headerBytes: number;
  readonly totalBytes: number;
}

const hex = (value: number, digits: number): string =>
  value.toString(16).padStart(digits, "0");

/** Read one chunk header and check that it fits inside its parent. */
const readChunkHeader = (
  reader: BinaryReader,
  offset: number,
  parentEnd: number,
  label: string,
): ChunkHeader => {
  if (parentEnd - offset < CHUNK_HEADER_BYTES)
    throw new BinaryFormatFailure(
      "truncated",
      `${label} at 0x${hex(offset, 1)} has no room for its 8-byte chunk header`,
      { format: FORMAT, offset, field: label },
    );
  const type = reader.u16(offset);
  const headerBytes = reader.u16(offset + 2);
  const totalBytes = reader.u32(offset + 4);
  if (headerBytes < CHUNK_HEADER_BYTES || headerBytes > totalBytes)
    throw new BinaryFormatFailure(
      "malformed",
      `${label} at 0x${hex(offset, 1)} declares header size ${String(headerBytes)} and chunk size ${String(totalBytes)}`,
      { format: FORMAT, offset, field: label },
    );
  if (totalBytes > parentEnd - offset)
    throw new BinaryFormatFailure(
      "truncated",
      `${label} at 0x${hex(offset, 1)} declares ${String(totalBytes)} bytes, past the end of its parent`,
      { format: FORMAT, offset, field: label },
    );
  return { offset, type, headerBytes, totalBytes };
};

/** Check that a chunk's fixed header holds at least the bytes this record needs. */
const requireHeader = (
  chunk: ChunkHeader,
  required: number,
  label: string,
): void => {
  if (chunk.headerBytes < required)
    throw new BinaryFormatFailure(
      "malformed",
      `${label} at 0x${hex(chunk.offset, 1)} has a ${String(chunk.headerBytes)}-byte header; ${String(required)} bytes are required`,
      { format: FORMAT, offset: chunk.offset, field: label },
    );
};

/** Lazily decoded strings of one `ResStringPool` chunk. */
class StringPool {
  readonly #cache = new Map<number, string>();
  readonly #utf16 = new TextDecoder("utf-16le", { fatal: true });

  private constructor(
    readonly reader: BinaryReader,
    readonly count: number,
    readonly styleCount: number,
    readonly utf8: boolean,
    /** Absolute offset of the string offset table. */
    readonly offsetsStart: number,
    /** Absolute offset that string offsets are relative to. */
    readonly stringsStart: number,
    /** Absolute end of the pool chunk; no string may cross it. */
    readonly end: number,
  ) {}

  static read(reader: BinaryReader, chunk: ChunkHeader): StringPool {
    requireHeader(chunk, STRING_POOL_HEADER_BYTES, "string pool");
    const count = reader.u32(chunk.offset + 8);
    const styleCount = reader.u32(chunk.offset + 12);
    const flags = reader.u32(chunk.offset + 16);
    const stringsStart = reader.u32(chunk.offset + 20);
    const end = chunk.offset + chunk.totalBytes;
    const offsetsStart = chunk.offset + chunk.headerBytes;
    // Both offset tables must fit in the chunk before any string is read.
    const tableBytes = (count + styleCount) * 4;
    if (tableBytes > end - offsetsStart)
      throw new BinaryFormatFailure(
        "truncated",
        `string pool declares ${String(count)} strings and ${String(styleCount)} styles, but its offset tables do not fit in the chunk`,
        { format: FORMAT, offset: offsetsStart, field: "string pool offsets" },
      );
    if (count > 0 && chunk.offset + stringsStart > end)
      throw new BinaryFormatFailure(
        "malformed",
        "string pool string data starts past the end of the chunk",
        { format: FORMAT, offset: chunk.offset + 20, field: "stringsStart" },
      );
    return new StringPool(
      reader,
      count,
      styleCount,
      (flags & UTF8_FLAG) !== 0,
      offsetsStart,
      chunk.offset + stringsStart,
      end,
    );
  }

  /** The string at this index; a reference outside the pool is malformed. */
  get(index: number, label: string): string {
    if (index >= this.count)
      throw new BinaryFormatFailure(
        "malformed",
        `${label} refers to string ${String(index)}, but the pool holds ${String(this.count)}`,
        { format: FORMAT, field: label },
      );
    const cached = this.#cache.get(index);
    if (cached !== undefined) return cached;
    const start =
      this.stringsStart + this.reader.u32(this.offsetsStart + index * 4);
    const value = this.utf8
      ? this.#readUtf8(start, index)
      : this.#readUtf16(start, index);
    this.#cache.set(index, value);
    return value;
  }

  /** Optional string reference: `NO_ENTRY` names no string. */
  optional(index: number, label: string): string | null {
    return index === NO_ENTRY ? null : this.get(index, label);
  }

  #within(offset: number, bytes: number, index: number): void {
    if (offset < this.stringsStart || bytes > this.end - offset)
      throw new BinaryFormatFailure(
        "truncated",
        `string ${String(index)} extends past the end of the string pool`,
        { format: FORMAT, offset, field: "string pool string" },
      );
  }

  /** UTF-16 string: a u16 length (two when the high bit is set), units, then a NUL unit. */
  #readUtf16(start: number, index: number): string {
    this.#within(start, 2, index);
    let units = this.reader.u16(start);
    let cursor = start + 2;
    if ((units & 0x8000) !== 0) {
      this.#within(cursor, 2, index);
      units = ((units & 0x7fff) << 16) | this.reader.u16(cursor);
      cursor += 2;
    }
    this.#within(cursor, units * 2 + 2, index);
    if (this.reader.u16(cursor + units * 2) !== 0)
      throw new BinaryFormatFailure(
        "malformed",
        `string ${String(index)} is not NUL-terminated`,
        {
          format: FORMAT,
          offset: cursor + units * 2,
          field: "string pool string",
        },
      );
    try {
      return this.#utf16.decode(
        this.reader.range(cursor, units * 2, "string pool string"),
      );
    } catch (cause) {
      if (cause instanceof BinaryFormatFailure) throw cause;
      throw new BinaryFormatFailure(
        "malformed",
        `string ${String(index)} is not well-formed UTF-16`,
        { format: FORMAT, offset: cursor, field: "string pool string" },
      );
    }
  }

  /** One- or two-byte length: the high bit of the first byte selects two. */
  #readUtf8Length(
    cursor: number,
    index: number,
  ): { value: number; next: number } {
    this.#within(cursor, 1, index);
    const first = this.reader.u8(cursor);
    if ((first & 0x80) === 0) return { value: first, next: cursor + 1 };
    this.#within(cursor + 1, 1, index);
    return {
      value: ((first & 0x7f) << 8) | this.reader.u8(cursor + 1),
      next: cursor + 2,
    };
  }

  /** UTF-8 string: UTF-16 length, UTF-8 byte length, bytes, then a NUL byte. */
  #readUtf8(start: number, index: number): string {
    // The first length counts UTF-16 units and is not needed to decode.
    const utf16Length = this.#readUtf8Length(start, index);
    const byteLength = this.#readUtf8Length(utf16Length.next, index);
    const cursor = byteLength.next;
    this.#within(cursor, byteLength.value + 1, index);
    if (this.reader.u8(cursor + byteLength.value) !== 0)
      throw new BinaryFormatFailure(
        "malformed",
        `string ${String(index)} is not NUL-terminated`,
        {
          format: FORMAT,
          offset: cursor + byteLength.value,
          field: "string pool string",
        },
      );
    try {
      return decodeStrictUtf8(
        this.reader.range(cursor, byteLength.value, "string pool string"),
        "preserve",
      );
    } catch (cause) {
      if (cause instanceof BinaryFormatFailure) throw cause;
      throw new BinaryFormatFailure(
        "malformed",
        `string ${String(index)} is not well-formed UTF-8`,
        { format: FORMAT, offset: cursor, field: "string pool string" },
      );
    }
  }
}

const escapeAttribute = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const escapeText = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** Render a `Res_value`; types not defined by `ResourceTypes.h` stay raw. */
const renderValue = (
  reader: BinaryReader,
  pool: StringPool,
  valueOffset: number,
  counts: { unknownValueTypes: number },
): string => {
  const dataType = reader.u8(valueOffset + 3);
  const dataOffset = valueOffset + 4;
  const data = reader.u32(dataOffset);
  switch (dataType) {
    case TYPE_NULL:
      return data === 1 ? "@empty" : "@null";
    case TYPE_REFERENCE:
    case TYPE_DYNAMIC_REFERENCE:
      return data === 0 ? "@null" : `@0x${hex(data, 8)}`;
    case TYPE_ATTRIBUTE:
    case TYPE_DYNAMIC_ATTRIBUTE:
      return `?0x${hex(data, 8)}`;
    case TYPE_STRING:
      return pool.get(data, "attribute string value");
    case TYPE_FLOAT:
      return String(reader.f32(dataOffset));
    case TYPE_DIMENSION:
    case TYPE_FRACTION: {
      const units =
        dataType === TYPE_DIMENSION ? DIMENSION_UNITS : FRACTION_UNITS;
      const unit = units[data & 0xf];
      // The signed 24-bit mantissa sits above the radix and unit nibbles.
      const radix = RADIX_MULTIPLIERS[(data >>> 4) & 0x3] ?? 0;
      const value = (reader.i32(dataOffset) & ~0xff) * radix;
      if (unit === undefined) break;
      return dataType === TYPE_FRACTION
        ? `${String(value * 100)}${unit}`
        : `${String(value)}${unit}`;
    }
    case TYPE_INT_DEC:
      return String(reader.i32(dataOffset));
    case TYPE_INT_HEX:
      return `0x${hex(data, 8)}`;
    case TYPE_INT_BOOLEAN:
      return data === 0 ? "false" : "true";
    default:
      if (dataType >= TYPE_FIRST_COLOR && dataType <= TYPE_LAST_COLOR)
        return `#${hex(data, 8)}`;
  }
  counts.unknownValueTypes += 1;
  return `(type 0x${hex(dataType, 2)})0x${hex(data, 8)}`;
};

interface OpenElement {
  readonly namespace: number;
  readonly name: number;
  readonly qualifiedName: string;
}

interface NamespaceScope {
  readonly prefix: string;
  readonly uri: string;
}

const parseDocument = (
  bytes: Uint8Array,
  output: Budget,
): AndroidBinaryXmlDocument => {
  const reader = BinaryReader.fromView(bytes, true, FORMAT);
  const root = readChunkHeader(reader, 0, bytes.length, "XML document");
  if (root.type !== RES_XML_TYPE)
    throw new BinaryFormatFailure(
      "malformed",
      `document starts with chunk type 0x${hex(root.type, 4)}, not RES_XML_TYPE`,
      { format: FORMAT, offset: 0, field: "chunk type" },
    );
  const documentEnd = root.totalBytes;

  let pool: StringPool | undefined;
  let resourceIds: readonly number[] = [];
  const namespaces: NamespaceScope[] = [];
  let pendingNamespaces: NamespaceScope[] = [];
  const open: OpenElement[] = [];
  const parts: string[] = [];
  const counts = { unknownValueTypes: 0 };
  let namespaceCount = 0;
  let elementCount = 0;
  let attributeCount = 0;
  let characterDataCount = 0;
  let maximumDepth = 0;
  let skippedChunkCount = 0;
  let namelessAttributeCount = 0;
  let unboundNamespaceCount = 0;
  /** A start tag still waiting for `>` or `/>`. */
  let tagOpen = false;

  const emit = (text: string): void => {
    output.charge(Buffer.byteLength(text, "utf8"), () =>
      decodeLimit(FORMAT, "decoded XML exceeds the expanded-bytes budget", {
        name: EXPANDED_BYTES_LIMIT,
        maximum: output.maximum,
      }),
    );
    parts.push(text);
  };
  const closePendingTag = (): void => {
    if (!tagOpen) return;
    emit(">\n");
    tagOpen = false;
  };
  const requirePool = (chunk: ChunkHeader): StringPool => {
    if (pool === undefined)
      throw new BinaryFormatFailure(
        "malformed",
        `XML record at 0x${hex(chunk.offset, 1)} precedes the string pool`,
        { format: FORMAT, offset: chunk.offset, field: "chunk order" },
      );
    return pool;
  };
  const qualify = (
    strings: StringPool,
    namespace: number,
    name: string,
  ): string => {
    if (namespace === NO_ENTRY) return name;
    const uri = strings.get(namespace, "namespace URI");
    for (let index = namespaces.length - 1; index >= 0; index -= 1) {
      const scope = namespaces[index];
      if (scope?.uri === uri)
        return scope.prefix === "" ? name : `${scope.prefix}:${name}`;
    }
    unboundNamespaceCount += 1;
    return name;
  };

  emit(XML_DECLARATION);
  let offset = root.headerBytes;
  while (offset < documentEnd) {
    const chunk = readChunkHeader(
      reader,
      offset,
      documentEnd,
      "XML child chunk",
    );
    const body = chunk.offset + chunk.headerBytes;
    switch (chunk.type) {
      case RES_STRING_POOL_TYPE:
        if (pool !== undefined)
          throw new BinaryFormatFailure(
            "malformed",
            `second string pool at 0x${hex(chunk.offset, 1)}`,
            { format: FORMAT, offset: chunk.offset, field: "string pool" },
          );
        pool = StringPool.read(reader, chunk);
        break;
      case RES_XML_RESOURCE_MAP_TYPE: {
        const count = Math.floor((chunk.totalBytes - chunk.headerBytes) / 4);
        const ids: number[] = [];
        for (let index = 0; index < count; index += 1)
          ids.push(reader.u32(body + index * 4));
        resourceIds = ids;
        break;
      }
      case RES_XML_START_NAMESPACE_TYPE:
      case RES_XML_END_NAMESPACE_TYPE: {
        const strings = requirePool(chunk);
        requireHeader(chunk, XML_NODE_HEADER_BYTES, "namespace record");
        const prefix =
          strings.optional(reader.u32(body), "namespace prefix") ?? "";
        const uri = strings.get(reader.u32(body + 4), "namespace URI");
        if (chunk.type === RES_XML_START_NAMESPACE_TYPE) {
          const scope = { prefix, uri };
          namespaces.push(scope);
          pendingNamespaces.push(scope);
          namespaceCount += 1;
        } else {
          const top = namespaces.pop();
          if (top?.uri !== uri || top.prefix !== prefix)
            throw new BinaryFormatFailure(
              "malformed",
              `namespace end at 0x${hex(chunk.offset, 1)} does not match the innermost namespace start`,
              { format: FORMAT, offset: chunk.offset, field: "namespace end" },
            );
        }
        break;
      }
      case RES_XML_START_ELEMENT_TYPE: {
        const strings = requirePool(chunk);
        requireHeader(chunk, XML_NODE_HEADER_BYTES, "element start");
        closePendingTag();
        const namespace = reader.u32(body);
        const name = reader.u32(body + 4);
        const attributeStart = reader.u16(body + 8);
        const attributeBytes = reader.u16(body + 10);
        const attributeTotal = reader.u16(body + 12);
        if (
          attributeBytes < ATTRIBUTE_BYTES ||
          attributeStart < ATTRIBUTE_EXTENSION_BYTES
        )
          throw new BinaryFormatFailure(
            "malformed",
            `element start at 0x${hex(chunk.offset, 1)} declares ${String(attributeBytes)}-byte attributes from offset ${String(attributeStart)}`,
            { format: FORMAT, offset: chunk.offset, field: "attribute layout" },
          );
        const chunkEnd = chunk.offset + chunk.totalBytes;
        if (attributeStart + attributeTotal * attributeBytes > chunkEnd - body)
          throw new BinaryFormatFailure(
            "truncated",
            `element start at 0x${hex(chunk.offset, 1)} declares ${String(attributeTotal)} attributes past the end of its chunk`,
            { format: FORMAT, offset: chunk.offset, field: "attributes" },
          );
        const qualifiedName = qualify(
          strings,
          namespace,
          strings.get(name, "element name"),
        );
        emit(`${INDENT.repeat(open.length)}<${qualifiedName}`);
        for (const scope of pendingNamespaces)
          emit(
            scope.prefix === ""
              ? ` xmlns="${escapeAttribute(scope.uri)}"`
              : ` xmlns:${scope.prefix}="${escapeAttribute(scope.uri)}"`,
          );
        pendingNamespaces = [];
        for (let index = 0; index < attributeTotal; index += 1) {
          const attribute = body + attributeStart + index * attributeBytes;
          const nameIndex = reader.u32(attribute + 4);
          let attributeName = strings.get(nameIndex, "attribute name");
          if (attributeName === "") {
            // Android resolves attributes by resource id, so a name may be absent.
            const id = resourceIds[nameIndex];
            if (id === undefined)
              throw new BinaryFormatFailure(
                "malformed",
                `attribute ${String(index)} at 0x${hex(attribute, 1)} has neither a name nor a resource id`,
                { format: FORMAT, offset: attribute, field: "attribute name" },
              );
            attributeName = `_0x${hex(id, 8)}`;
            namelessAttributeCount += 1;
          }
          const value = renderValue(reader, strings, attribute + 12, counts);
          emit(
            ` ${qualify(strings, reader.u32(attribute), attributeName)}="${escapeAttribute(value)}"`,
          );
        }
        tagOpen = true;
        open.push({ namespace, name, qualifiedName });
        elementCount += 1;
        attributeCount += attributeTotal;
        maximumDepth = Math.max(maximumDepth, open.length);
        break;
      }
      case RES_XML_END_ELEMENT_TYPE: {
        requirePool(chunk);
        requireHeader(chunk, XML_NODE_HEADER_BYTES, "element end");
        const top = open.pop();
        if (
          top === undefined ||
          top.namespace !== reader.u32(body) ||
          top.name !== reader.u32(body + 4)
        )
          throw new BinaryFormatFailure(
            "malformed",
            `element end at 0x${hex(chunk.offset, 1)} does not match the innermost open element`,
            { format: FORMAT, offset: chunk.offset, field: "element end" },
          );
        if (tagOpen) {
          emit("/>\n");
          tagOpen = false;
        } else emit(`${INDENT.repeat(open.length)}</${top.qualifiedName}>\n`);
        break;
      }
      case RES_XML_CDATA_TYPE: {
        const strings = requirePool(chunk);
        requireHeader(chunk, XML_NODE_HEADER_BYTES, "character data");
        if (open.length === 0)
          throw new BinaryFormatFailure(
            "malformed",
            `character data at 0x${hex(chunk.offset, 1)} is outside every element`,
            { format: FORMAT, offset: chunk.offset, field: "character data" },
          );
        closePendingTag();
        const text = strings.get(reader.u32(body), "character data");
        emit(`${INDENT.repeat(open.length)}${escapeText(text)}\n`);
        characterDataCount += 1;
        break;
      }
      default:
        skippedChunkCount += 1;
    }
    offset += chunk.totalBytes;
  }

  if (open.length > 0)
    throw new BinaryFormatFailure(
      "truncated",
      `document ends with ${String(open.length)} unclosed elements`,
      { format: FORMAT, offset: documentEnd, field: "element end" },
    );
  if (pool === undefined)
    throw new BinaryFormatFailure("malformed", "document has no string pool", {
      format: FORMAT,
      offset: 0,
      field: "string pool",
    });

  return {
    facts: {
      declaredBytes: root.totalBytes,
      trailingBytes: bytes.length - root.totalBytes,
      stringCount: pool.count,
      styleCount: pool.styleCount,
      stringEncoding: pool.utf8 ? "utf-8" : "utf-16",
      resourceIdCount: resourceIds.length,
      namespaceCount,
      elementCount,
      attributeCount,
      characterDataCount,
      maximumDepth,
      skippedChunkCount,
      unknownValueTypeCount: counts.unknownValueTypes,
      namelessAttributeCount,
      unboundNamespaceCount,
    },
    xml: Buffer.from(parts.join(""), "utf8"),
  };
};

/**
 * Decode one AXML document to XML text. Decoded text is charged against
 * `expandedBytes` before it is retained, so a small file cannot expand
 * without bound.
 */
export const parseAndroidBinaryXml = (
  bytes: Uint8Array,
  expandedBytes: number,
): Result<AndroidBinaryXmlDocument, RegionDecodeFailure> => {
  const output = new Budget(expandedBytes);
  try {
    return ok(parseDocument(bytes, output));
  } catch (cause) {
    // A limit is checked first: BinaryFormatFailure is also a ParseFailureError.
    if (cause instanceof ParseFailureError && cause.failure.kind === "limit")
      return err({
        kind: "limit",
        message: "Android binary XML reached its artifact admission.",
        readerLimit: {
          parameter: "artifact_limits.expanded_bytes",
          effective: expandedBytes,
          unit: "bytes",
        },
        boundary: "memory",
      });
    if (cause instanceof BinaryFormatFailure) {
      const { failure } = cause;
      return err({
        kind:
          failure.kind === "truncated"
            ? "truncated"
            : failure.kind === "unsupported"
              ? "unsupported"
              : "malformed",
        message: failure.detail,
      });
    }
    throw cause;
  }
};
