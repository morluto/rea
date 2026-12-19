/**
 * Android binary XML (AXML): the compiled form of `AndroidManifest.xml` and
 * `res/**.xml` documents inside an APK. This module and its
 * `androidBinaryXml*` siblings are the only place AXML bytes are interpreted.
 *
 * A document is one `RES_XML_TYPE` chunk whose body is a chain of child
 * chunks: a string pool, an optional resource-id map, then namespace, element
 * and character-data records in document order. The decoded XML adds no
 * whitespace, so character data keeps exactly the compiled text.
 */
import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import { Budget } from "./budget.js";
import type { RegionDecodeFailure } from "./firmware/regionDecoder.js";
import {
  AXML_FORMAT,
  AxmlChunkType,
  type ChunkHeader,
  hex,
  malformed,
  NO_ENTRY,
  readChunkHeader,
  requireBody,
  requireHeader,
  truncated,
  XML_NODE_HEADER_BYTES,
} from "./androidBinaryXmlFormat.js";
import {
  type NamespaceBinding,
  NamespaceScopes,
  type ResolvedName,
} from "./androidBinaryXmlNamespaces.js";
import { StringPool } from "./androidBinaryXmlStrings.js";
import {
  escapedByteLength,
  escapeXml,
  renderValue,
  requireNcName,
  requireXmlCharacters,
  type XmlTextKind,
} from "./androidBinaryXmlText.js";
import { decodeLimit, ParseFailureError } from "./parseFailure.js";
import { err, ok, type Result } from "./result.js";

/** The shared decoded-output allowance this decoder charges. */
const EXPANDED_BYTES_LIMIT = "artifact_limits.expanded_bytes";
/** `ResXMLTree_attrExt`: ns, name, then six u16 fields. */
const ATTRIBUTE_EXTENSION_BYTES = 20;
/** `ResXMLTree_attribute`: ns, name, rawValue, then an 8-byte `Res_value`. */
const ATTRIBUTE_BYTES = 20;
/** `ResXMLTree_namespaceExt` and `ResXMLTree_endElementExt`: two references. */
const NAME_EXTENSION_BYTES = 8;
/** `ResXMLTree_cdataExt`: a string reference and an 8-byte `Res_value`. */
const CHARACTER_DATA_BYTES = 12;
/**
 * Retained size charged for one namespace record or open element while it
 * is in scope: the record object and its entries in the scope indexes. A
 * document with many records or deep nesting stops at the allowance instead
 * of growing state the output does not account for.
 */
const RETAINED_SCOPE_BYTES = 128;
const XML_DECLARATION = '<?xml version="1.0" encoding="utf-8"?>\n';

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
  /** Child chunks of a type this parser does not interpret; skipped whole. */
  readonly skippedChunkCount: number;
  /** Attribute values whose `Res_value` type is undefined; rendered raw. */
  readonly unknownValueTypeCount: number;
  /** Attributes with an empty name, rendered by resource id instead. */
  readonly namelessAttributeCount: number;
  /** Names whose namespace URI has no namespace record in scope. */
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

interface OpenElement {
  readonly namespace: number;
  readonly name: number;
  readonly qualifiedName: string;
  /** Namespace declarations to release when the element ends. */
  readonly scopeMark: number;
}

const qualified = (prefix: string, local: string): string =>
  prefix === "" ? local : `${prefix}:${local}`;

const declarationText = ({ prefix, uri }: NamespaceBinding) => ({
  before: prefix === "" ? ' xmlns="' : ` xmlns:${prefix}="`,
  value: requireXmlCharacters(uri, "namespace URI"),
});

/** Walks one AXML document's chunks and writes the XML they describe. */
class AxmlDecoder {
  readonly #reader: BinaryReader;
  readonly #budget: Budget;
  readonly #parts: string[] = [];
  readonly #namespaces = new NamespaceScopes();
  readonly #open: OpenElement[] = [];
  #pool: StringPool | undefined;
  #resourceIds: readonly number[] = [];
  /** A start tag still waiting for `>` or `/>`. */
  #tagOpen = false;
  #rootSeen = false;
  readonly #counts = {
    namespaces: 0,
    elements: 0,
    attributes: 0,
    characterData: 0,
    maximumDepth: 0,
    skippedChunks: 0,
    unknownValueTypes: 0,
    namelessAttributes: 0,
    unboundNamespaces: 0,
  };

  constructor(bytes: Uint8Array, expandedBytes: number) {
    this.#reader = BinaryReader.fromView(bytes, true, AXML_FORMAT);
    this.#budget = new Budget(expandedBytes);
  }

  /** Charge retained bytes before they are allocated. */
  readonly charge = (bytes: number): void => {
    this.#budget.charge(bytes, () =>
      decodeLimit(
        AXML_FORMAT,
        "decoded XML exceeds the expanded-bytes budget",
        {
          name: EXPANDED_BYTES_LIMIT,
          maximum: this.#budget.maximum,
          required: this.#budget.used + bytes,
        },
      ),
    );
  };

  decode(): AndroidBinaryXmlDocument {
    const length = this.#reader.bytes.length;
    const root = readChunkHeader(this.#reader, 0, length, "XML document");
    if (root.type !== AxmlChunkType.xml)
      throw malformed(
        `document starts with chunk type 0x${hex(root.type, 4)}, not RES_XML_TYPE`,
        0,
        "chunk type",
      );
    this.#emit(XML_DECLARATION);
    for (let offset = root.headerBytes; offset < root.totalBytes;) {
      const chunk = readChunkHeader(
        this.#reader,
        offset,
        root.totalBytes,
        "XML child chunk",
      );
      this.#record(chunk);
      offset += chunk.totalBytes;
    }
    const pool = this.#finish(root.totalBytes);
    return {
      facts: this.#facts(root, pool),
      xml: Buffer.from(this.#parts.join(""), "utf8"),
    };
  }

  #record(chunk: ChunkHeader): void {
    switch (chunk.type) {
      case AxmlChunkType.stringPool:
        if (this.#pool !== undefined)
          throw malformed("second string pool", chunk.offset, "string pool");
        this.#pool = new StringPool({
          reader: this.#reader,
          chunk,
          charge: this.charge,
        });
        return;
      case AxmlChunkType.resourceMap:
        this.#resourceMap(chunk);
        return;
      case AxmlChunkType.startNamespace:
      case AxmlChunkType.endNamespace:
        this.#namespace(chunk);
        return;
      case AxmlChunkType.startElement:
        this.#startElement(chunk);
        return;
      case AxmlChunkType.endElement:
        this.#endElement(chunk);
        return;
      case AxmlChunkType.characterData:
        this.#characterData(chunk);
        return;
      default:
        this.#counts.skippedChunks += 1;
    }
  }

  /** Check the record's header and body, and that the string pool came first. */
  #node(chunk: ChunkHeader, bodyBytes: number, label: string): StringPool {
    if (this.#pool === undefined)
      throw malformed(
        `${label} at 0x${hex(chunk.offset, 1)} precedes the string pool`,
        chunk.offset,
        "chunk order",
      );
    requireHeader(chunk, XML_NODE_HEADER_BYTES, label);
    requireBody(chunk, bodyBytes, label);
    return this.#pool;
  }

  #resourceMap(chunk: ChunkHeader): void {
    const count = Math.floor((chunk.totalBytes - chunk.headerBytes) / 4);
    this.charge(count * 8);
    const body = chunk.offset + chunk.headerBytes;
    this.#resourceIds = Array.from({ length: count }, (_, index) =>
      this.#reader.u32(body + index * 4),
    );
  }

  #namespace(chunk: ChunkHeader): void {
    const pool = this.#node(chunk, NAME_EXTENSION_BYTES, "namespace record");
    const body = chunk.offset + chunk.headerBytes;
    const binding = {
      prefix: pool.optional(this.#reader.u32(body), "namespace prefix") ?? "",
      uri: pool.get(this.#reader.u32(body + 4), "namespace URI"),
    };
    if (chunk.type === AxmlChunkType.endNamespace) {
      this.#namespaces.end(binding, chunk.offset);
      return;
    }
    this.charge(RETAINED_SCOPE_BYTES);
    this.#namespaces.start(binding);
    this.#counts.namespaces += 1;
  }

  #startElement(chunk: ChunkHeader): void {
    const pool = this.#node(chunk, ATTRIBUTE_EXTENSION_BYTES, "element start");
    if (this.#open.length === 0) {
      if (this.#rootSeen)
        throw malformed("second root element", chunk.offset, "element start");
      this.#rootSeen = true;
    }
    this.#closePendingTag();
    const body = chunk.offset + chunk.headerBytes;
    const namespace = this.#reader.u32(body);
    const name = this.#reader.u32(body + 4);
    this.charge(RETAINED_SCOPE_BYTES);
    const uri = this.#uri(pool, namespace);
    const scopeMark = this.#namespaces.mark();
    const declarations = this.#namespaces.declarePending(uri);
    const resolved = this.#namespaces.element(uri);
    const qualifiedName = qualified(
      resolved.prefix,
      requireNcName(pool.get(name, "element name"), "element name"),
    );
    this.#emit(`<${qualifiedName}`);
    for (const declaration of declarations) this.#declaration(declaration);
    this.#resolved(resolved);
    this.#attributes(chunk, pool);
    this.#tagOpen = true;
    this.#open.push({ namespace, name, qualifiedName, scopeMark });
    this.#counts.elements += 1;
    this.#counts.maximumDepth = Math.max(
      this.#counts.maximumDepth,
      this.#open.length,
    );
  }

  #attributes(chunk: ChunkHeader, pool: StringPool): void {
    const body = chunk.offset + chunk.headerBytes;
    const start = this.#reader.u16(body + 8);
    const size = this.#reader.u16(body + 10);
    const count = this.#reader.u16(body + 12);
    if (size < ATTRIBUTE_BYTES || start < ATTRIBUTE_EXTENSION_BYTES)
      throw malformed(
        `element start declares ${String(size)}-byte attributes from offset ${String(start)}`,
        chunk.offset,
        "attribute layout",
      );
    if (start + count * size > chunk.totalBytes - chunk.headerBytes)
      throw truncated(
        `element start declares ${String(count)} attributes past the end of its chunk`,
        chunk.offset,
        "attributes",
      );
    const seen = new Set<string>();
    for (let index = 0; index < count; index += 1)
      this.#attribute(pool, body + start + index * size, seen);
    this.#counts.attributes += count;
  }

  #attribute(pool: StringPool, offset: number, seen: Set<string>): void {
    const local = this.#attributeName(pool, offset);
    const uri = this.#uri(pool, this.#reader.u32(offset));
    const key = `${uri ?? ""} ${local}`;
    if (seen.has(key))
      throw malformed(
        `element repeats attribute ${JSON.stringify(local)}`,
        offset,
        "attribute name",
      );
    seen.add(key);
    const resolved = this.#namespaces.attribute(uri);
    this.#resolved(resolved);
    const value = renderValue(this.#reader, pool, offset + 12);
    if (!value.known) this.#counts.unknownValueTypes += 1;
    this.#escaped(
      ` ${qualified(resolved.prefix, local)}="`,
      requireXmlCharacters(value.text, "attribute value"),
      "attribute",
    );
    this.#emit('"');
  }

  #attributeName(pool: StringPool, offset: number): string {
    const nameIndex = this.#reader.u32(offset + 4);
    const name = pool.get(nameIndex, "attribute name");
    if (name !== "") return requireNcName(name, "attribute name");
    // Android resolves attributes by resource id, so a name may be absent.
    const id = this.#resourceIds[nameIndex];
    if (id === undefined)
      throw malformed(
        "attribute has neither a name nor a resource id",
        offset,
        "attribute name",
      );
    this.#counts.namelessAttributes += 1;
    return `_0x${hex(id, 8)}`;
  }

  #endElement(chunk: ChunkHeader): void {
    this.#node(chunk, NAME_EXTENSION_BYTES, "element end");
    const body = chunk.offset + chunk.headerBytes;
    const top = this.#open.pop();
    if (
      top?.namespace !== this.#reader.u32(body) ||
      top.name !== this.#reader.u32(body + 4)
    )
      throw malformed(
        "element end does not match the innermost open element",
        chunk.offset,
        "element end",
      );
    this.#emit(this.#tagOpen ? "/>" : `</${top.qualifiedName}>`);
    this.#tagOpen = false;
    this.#namespaces.release(top.scopeMark);
  }

  #characterData(chunk: ChunkHeader): void {
    const pool = this.#node(chunk, CHARACTER_DATA_BYTES, "character data");
    if (this.#open.length === 0)
      throw malformed(
        "character data is outside every element",
        chunk.offset,
        "character data",
      );
    this.#closePendingTag();
    const body = chunk.offset + chunk.headerBytes;
    const text = pool.get(this.#reader.u32(body), "character data");
    this.#escaped("", requireXmlCharacters(text, "character data"), "text");
    this.#counts.characterData += 1;
  }

  /** Check the end state: one closed root and no open namespace record. */
  #finish(end: number): StringPool {
    if (this.#open.length > 0)
      throw truncated(
        `document ends with ${String(this.#open.length)} unclosed elements`,
        end,
        "element end",
      );
    if (this.#namespaces.openRecords > 0)
      throw truncated(
        `document ends with ${String(this.#namespaces.openRecords)} unclosed namespace records`,
        end,
        "namespace end",
      );
    if (this.#pool === undefined)
      throw malformed("document has no string pool", 0, "string pool");
    if (!this.#rootSeen)
      throw malformed("document has no root element", 0, "element start");
    this.#emit("\n");
    return this.#pool;
  }

  #facts(root: ChunkHeader, pool: StringPool): AndroidBinaryXmlFacts {
    const counts = this.#counts;
    return {
      declaredBytes: root.totalBytes,
      trailingBytes: this.#reader.bytes.length - root.totalBytes,
      stringCount: pool.count,
      styleCount: pool.styleCount,
      stringEncoding: pool.utf8 ? "utf-8" : "utf-16",
      resourceIdCount: this.#resourceIds.length,
      namespaceCount: counts.namespaces,
      elementCount: counts.elements,
      attributeCount: counts.attributes,
      characterDataCount: counts.characterData,
      maximumDepth: counts.maximumDepth,
      skippedChunkCount: counts.skippedChunks,
      unknownValueTypeCount: counts.unknownValueTypes,
      namelessAttributeCount: counts.namelessAttributes,
      unboundNamespaceCount: counts.unboundNamespaces,
    };
  }

  #uri(pool: StringPool, index: number): string | null {
    return index === NO_ENTRY ? null : pool.get(index, "namespace URI");
  }

  #resolved(resolved: ResolvedName): void {
    if (resolved.unbound) this.#counts.unboundNamespaces += 1;
    if (resolved.declaration !== undefined)
      this.#declaration(resolved.declaration);
  }

  #declaration(binding: NamespaceBinding): void {
    const { before, value } = declarationText(binding);
    this.#escaped(before, value, "attribute");
    this.#emit('"');
  }

  #closePendingTag(): void {
    if (!this.#tagOpen) return;
    this.#emit(">");
    this.#tagOpen = false;
  }

  /** Charge the escaped size before building the escaped text. */
  #escaped(before: string, value: string, kind: XmlTextKind): void {
    this.charge(
      Buffer.byteLength(before, "utf8") + escapedByteLength(value, kind),
    );
    this.#parts.push(before, escapeXml(value, kind));
  }

  #emit(text: string): void {
    this.charge(Buffer.byteLength(text, "utf8"));
    this.#parts.push(text);
  }
}

/**
 * Decode one AXML document to XML text. Decoded strings and output are
 * charged against `expandedBytes` before they are retained, so a small file
 * cannot expand without bound.
 */
export const parseAndroidBinaryXml = (
  bytes: Uint8Array,
  expandedBytes: number,
): Result<AndroidBinaryXmlDocument, RegionDecodeFailure> => {
  try {
    return ok(new AxmlDecoder(bytes, expandedBytes).decode());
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
          failure.kind === "truncated" || failure.kind === "unsupported"
            ? failure.kind
            : "malformed",
        message: failure.detail,
      });
    }
    throw cause;
  }
};
