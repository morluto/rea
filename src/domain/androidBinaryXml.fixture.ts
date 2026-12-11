/**
 * Synthetic Android binary XML (AXML) documents for tests. The writer follows
 * the chunk layout aapt2 produces (AOSP `ResourceTypes.h`), so a fixture
 * carries real AXML structure without any third-party bytes. Raw chunks and
 * trailing bytes let a test describe malformed input directly.
 */

const NO_ENTRY = 0xffffffff;

export const AxmlValueType = {
  null: 0x00,
  reference: 0x01,
  string: 0x03,
  float: 0x04,
  dimension: 0x05,
  fraction: 0x06,
  intDec: 0x10,
  intHex: 0x11,
  boolean: 0x12,
  colorArgb8: 0x1c,
} as const;

export interface AxmlAttributeSpec {
  /** Namespace URI string index; absent for no namespace. */
  readonly ns?: number;
  readonly name: number;
  readonly type: number;
  readonly data: number;
}

export type AxmlRecordSpec =
  | {
      readonly kind: "startNamespace" | "endNamespace";
      /** Prefix string index; absent for the default namespace. */
      readonly prefix?: number;
      readonly uri: number;
    }
  | {
      readonly kind: "startElement";
      readonly ns?: number;
      readonly name: number;
      readonly attributes?: readonly AxmlAttributeSpec[];
    }
  | { readonly kind: "endElement"; readonly ns?: number; readonly name: number }
  | { readonly kind: "characterData"; readonly text: number }
  | {
      /** A chunk written exactly as given, for malformed or unknown input. */
      readonly kind: "chunk";
      readonly type: number;
      /** Header bytes after the 8-byte chunk header. */
      readonly header?: readonly number[];
      readonly body?: readonly number[];
    };

export interface AxmlDocumentSpec {
  readonly strings: readonly string[];
  readonly utf8?: boolean;
  /**
   * Pool entries as indexes into `strings`; defaults to one entry per
   * string. Repeating an index makes several entries share one string.
   */
  readonly entries?: readonly number[];
  readonly resourceIds?: readonly number[];
  readonly records: readonly AxmlRecordSpec[];
  /** Bytes after the document chunk. */
  readonly trailing?: readonly number[];
}

class Writer {
  readonly bytes: number[] = [];

  u8(value: number): this {
    this.bytes.push(value & 0xff);
    return this;
  }

  u16(value: number): this {
    return this.u8(value).u8(value >>> 8);
  }

  u32(value: number): this {
    return this.u16(value & 0xffff).u16(value >>> 16);
  }

  raw(bytes: readonly number[]): this {
    // One push per byte: spreading a large array into `push` exceeds the
    // engine's argument limit.
    for (const byte of bytes) this.bytes.push(byte);
    return this;
  }

  align(): this {
    while (this.bytes.length % 4 !== 0) this.u8(0);
    return this;
  }
}

const chunk = (
  type: number,
  header: readonly number[],
  body: readonly number[],
): number[] =>
  new Writer()
    .u16(type)
    .u16(8 + header.length)
    .u32(8 + header.length + body.length)
    .raw(header)
    .raw(body).bytes;

const utf8Length = (writer: Writer, length: number): void => {
  if (length < 0x80) writer.u8(length);
  else writer.u8(0x80 | (length >>> 8)).u8(length);
};

const encodeString = (value: string, utf8: boolean): number[] => {
  const writer = new Writer();
  if (utf8) {
    const bytes = Buffer.from(value, "utf8");
    utf8Length(writer, value.length);
    utf8Length(writer, bytes.length);
    return writer.raw([...bytes]).u8(0).bytes;
  }
  writer.u16(value.length);
  for (let index = 0; index < value.length; index += 1)
    writer.u16(value.charCodeAt(index));
  return writer.u16(0).bytes;
};

const stringPool = (spec: AxmlDocumentSpec): number[] => {
  const utf8 = spec.utf8 ?? false;
  const entries = spec.entries ?? spec.strings.map((_, index) => index);
  const data = new Writer();
  const offsets = spec.strings.map((value) => {
    const offset = data.bytes.length;
    data.raw(encodeString(value, utf8));
    return offset;
  });
  data.align();
  const header = new Writer()
    .u32(entries.length)
    .u32(0)
    .u32(utf8 ? 0x100 : 0)
    .u32(0x1c + entries.length * 4)
    .u32(0).bytes;
  const body = new Writer();
  for (const entry of entries) body.u32(offsets[entry] ?? 0);
  return chunk(0x0001, header, body.raw(data.bytes).bytes);
};

const nodeHeader = new Writer().u32(1).u32(NO_ENTRY).bytes;

const attribute = ({ ns, name, type, data }: AxmlAttributeSpec): number[] =>
  new Writer()
    .u32(ns ?? NO_ENTRY)
    .u32(name)
    .u32(type === AxmlValueType.string ? data : NO_ENTRY)
    .u16(8)
    .u8(0)
    .u8(type)
    .u32(data).bytes;

const record = (spec: AxmlRecordSpec): number[] => {
  switch (spec.kind) {
    case "startNamespace":
    case "endNamespace":
      return chunk(
        spec.kind === "startNamespace" ? 0x0100 : 0x0101,
        nodeHeader,
        new Writer().u32(spec.prefix ?? NO_ENTRY).u32(spec.uri).bytes,
      );
    case "startElement": {
      const attributes = spec.attributes ?? [];
      const body = new Writer()
        .u32(spec.ns ?? NO_ENTRY)
        .u32(spec.name)
        .u16(20)
        .u16(20)
        .u16(attributes.length)
        .u16(0)
        .u16(0)
        .u16(0);
      for (const item of attributes) body.raw(attribute(item));
      return chunk(0x0102, nodeHeader, body.bytes);
    }
    case "endElement":
      return chunk(
        0x0103,
        nodeHeader,
        new Writer().u32(spec.ns ?? NO_ENTRY).u32(spec.name).bytes,
      );
    case "characterData":
      return chunk(
        0x0104,
        nodeHeader,
        new Writer().u32(spec.text).u16(8).u8(0).u8(0).u32(0).bytes,
      );
    case "chunk":
      return chunk(spec.type, spec.header ?? [], spec.body ?? []);
  }
};

/** Build one AXML document from its strings and records. */
export const androidBinaryXml = (spec: AxmlDocumentSpec): Uint8Array => {
  const children = new Writer().raw(stringPool(spec));
  if (spec.resourceIds !== undefined) {
    const ids = new Writer();
    for (const id of spec.resourceIds) ids.u32(id);
    children.raw(chunk(0x0180, [], ids.bytes));
  }
  for (const item of spec.records) children.raw(record(item));
  return Uint8Array.from(
    new Writer()
      .raw(chunk(0x0003, [], children.bytes))
      .raw(spec.trailing ?? []).bytes,
  );
};
