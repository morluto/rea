/**
 * The `ResStringPool` chunk of an AXML document: every string the document
 * uses, stored once and referred to by index.
 */
import { BinaryFormatFailure, type BinaryReader } from "./binaryContainer.js";
import {
  type ChunkHeader,
  malformed,
  NO_ENTRY,
  requireHeader,
  truncated,
} from "./androidBinaryXmlFormat.js";
import { decodeStrictUtf8 } from "./strictUtf8.js";

/** `ResStringPool_header`: chunk header plus five u32 fields. */
const STRING_POOL_HEADER_BYTES = 0x1c;
const UTF8_FLAG = 0x100;
const FIELD = "string pool string";

export interface StringPoolSource {
  readonly reader: BinaryReader;
  readonly chunk: ChunkHeader;
  /**
   * Charges retained bytes before they are allocated; throws when the
   * document's allowance is exhausted.
   */
  readonly charge: (bytes: number) => void;
}

/** Lazily decoded strings of one `ResStringPool` chunk. */
export class StringPool {
  readonly count: number;
  readonly styleCount: number;
  readonly utf8: boolean;
  readonly #reader: BinaryReader;
  readonly #charge: (bytes: number) => void;
  /** Absolute offset of the string offset table. */
  readonly #offsetsStart: number;
  /** Absolute offset that string offsets are relative to. */
  readonly #stringsStart: number;
  /** Absolute end of the pool chunk; no string may cross it. */
  readonly #end: number;
  readonly #cache = new Map<number, string>();
  /** A leading U+FEFF is string content here, not an encoding signature. */
  readonly #utf16 = new TextDecoder("utf-16le", {
    fatal: true,
    ignoreBOM: true,
  });

  constructor({ reader, chunk, charge }: StringPoolSource) {
    requireHeader(chunk, STRING_POOL_HEADER_BYTES, "string pool");
    this.#reader = reader;
    this.#charge = charge;
    this.count = reader.u32(chunk.offset + 8);
    this.styleCount = reader.u32(chunk.offset + 12);
    this.utf8 = (reader.u32(chunk.offset + 16) & UTF8_FLAG) !== 0;
    this.#stringsStart = chunk.offset + reader.u32(chunk.offset + 20);
    this.#end = chunk.offset + chunk.totalBytes;
    this.#offsetsStart = chunk.offset + chunk.headerBytes;
    // Both offset tables must fit in the chunk before any string is read.
    if ((this.count + this.styleCount) * 4 > this.#end - this.#offsetsStart)
      throw truncated(
        `string pool declares ${String(this.count)} strings and ${String(this.styleCount)} styles, but its offset tables do not fit in the chunk`,
        this.#offsetsStart,
        "string pool offsets",
      );
    if (this.count > 0 && this.#stringsStart > this.#end)
      throw malformed(
        "string pool string data starts past the end of the chunk",
        chunk.offset + 20,
        "stringsStart",
      );
  }

  /** The string at this index; a reference outside the pool is malformed. */
  get(index: number, label: string): string {
    if (index >= this.count)
      throw malformed(
        `${label} refers to string ${String(index)}, but the pool holds ${String(this.count)}`,
        undefined,
        label,
      );
    const cached = this.#cache.get(index);
    if (cached !== undefined) return cached;
    const start =
      this.#stringsStart + this.#reader.u32(this.#offsetsStart + index * 4);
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
    if (offset < this.#stringsStart || bytes > this.#end - offset)
      throw truncated(
        `string ${String(index)} extends past the end of the string pool`,
        offset,
        FIELD,
      );
  }

  #terminated(byte: number, offset: number, index: number): void {
    if (byte !== 0)
      throw malformed(
        `string ${String(index)} is not NUL-terminated`,
        offset,
        FIELD,
      );
  }

  /** u16 length (two units when the high bit is set), the units, then NUL. */
  #readUtf16(start: number, index: number): string {
    this.#within(start, 2, index);
    let units = this.#reader.u16(start);
    let cursor = start + 2;
    if ((units & 0x8000) !== 0) {
      this.#within(cursor, 2, index);
      units = ((units & 0x7fff) << 16) | this.#reader.u16(cursor);
      cursor += 2;
    }
    const bytes = units * 2;
    this.#within(cursor, bytes + 2, index);
    this.#terminated(this.#reader.u16(cursor + bytes), cursor + bytes, index);
    // A JavaScript string holds two bytes per UTF-16 unit.
    this.#charge(bytes);
    return this.#decode(cursor, bytes, index, (view) =>
      this.#utf16.decode(view),
    );
  }

  /** One- or two-byte length: the high bit of the first byte selects two. */
  #readUtf8Length(
    cursor: number,
    index: number,
  ): { value: number; next: number } {
    this.#within(cursor, 1, index);
    const first = this.#reader.u8(cursor);
    if ((first & 0x80) === 0) return { value: first, next: cursor + 1 };
    this.#within(cursor + 1, 1, index);
    return {
      value: ((first & 0x7f) << 8) | this.#reader.u8(cursor + 1),
      next: cursor + 2,
    };
  }

  /** UTF-16 length, UTF-8 byte length, the bytes, then a NUL byte. */
  #readUtf8(start: number, index: number): string {
    // The first length counts UTF-16 units and is not needed to decode.
    const utf16Length = this.#readUtf8Length(start, index);
    const byteLength = this.#readUtf8Length(utf16Length.next, index);
    const cursor = byteLength.next;
    const bytes = byteLength.value;
    this.#within(cursor, bytes + 1, index);
    this.#terminated(this.#reader.u8(cursor + bytes), cursor + bytes, index);
    // Each UTF-8 byte yields at most one UTF-16 unit of two bytes.
    this.#charge(bytes * 2);
    return this.#decode(cursor, bytes, index, (view) =>
      decodeStrictUtf8(view, "preserve"),
    );
  }

  #decode(
    cursor: number,
    bytes: number,
    index: number,
    decode: (view: Uint8Array) => string,
  ): string {
    try {
      return decode(this.#reader.range(cursor, bytes, FIELD));
    } catch (cause) {
      if (cause instanceof BinaryFormatFailure) throw cause;
      throw malformed(
        `string ${String(index)} is not well-formed ${this.utf8 ? "UTF-8" : "UTF-16"}`,
        cursor,
        FIELD,
      );
    }
  }
}
