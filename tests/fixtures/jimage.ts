import { deflateSync } from "node:zlib";

import { write32, write64 } from "../../src/native/BinaryInteger.fixture.js";

export interface JimageMember {
  readonly module?: string;
  readonly path: string;
  readonly data: string | Buffer;
  readonly decompressor?: string;
  readonly intermediateSize?: number;
  readonly terminal?: boolean;
  readonly attributes?: Readonly<Record<number, number>>;
}

interface JimageOptions {
  readonly little?: boolean;
  readonly version?: readonly [major: number, minor: number];
  readonly tree?: boolean;
  readonly treeRoot?: readonly [modules: number, packages: number];
  readonly resourceCount?: number;
  readonly unusedSlots?: number;
}

const encodeAttributes = (
  attributes: Readonly<Record<number, number>>,
): Buffer => {
  const parts: Buffer[] = [];
  for (const [kind, value] of Object.entries(attributes)) {
    if (value === 0) continue;
    const hex = value.toString(16);
    const bytes = Buffer.from(
      hex.padStart(hex.length + (hex.length % 2), "0"),
      "hex",
    );
    parts.push(Buffer.from([(Number(kind) << 3) | (bytes.length - 1)]), bytes);
  }
  return Buffer.concat([...parts, Buffer.from([0])]);
};

export const buildJimage = (
  members: readonly JimageMember[],
  options: JimageOptions = {},
): Buffer => {
  const little = options.little ?? true;
  const strings: Buffer[] = [Buffer.from([0])];
  let stringsBytes = 1;
  const known = new Map<string, number>([["", 0]]);
  const string = (text: string): number => {
    const seen = known.get(text);
    if (seen !== undefined) return seen;
    const bytes = Buffer.from(`${text}\0`, "utf8");
    const offset = stringsBytes;
    known.set(text, offset);
    strings.push(bytes);
    stringsBytes += bytes.length;
    return offset;
  };
  const u32 = (value: number): Buffer => {
    const bytes = Buffer.alloc(4);
    write32(bytes, 0, value, little);
    return bytes;
  };
  const content: Buffer[] = [];
  let contentBytes = 0;
  const store = (bytes: Buffer): number => {
    const offset = contentBytes;
    content.push(bytes);
    contentBytes += bytes.length;
    return offset;
  };
  const locations: Buffer[] = [Buffer.from([0])];
  let locationsBytes = 1;
  const slots: number[] = [];
  const locate = (attributes: Readonly<Record<number, number>>): number => {
    const bytes = encodeAttributes(attributes);
    const offset = locationsBytes;
    slots.push(offset);
    locations.push(bytes);
    locationsBytes += bytes.length;
    return offset;
  };
  for (const member of members) {
    const [, parent = "", base = "", extension = ""] =
      /^(?:(.*)\/)?([^/]*?)(?:\.([^./]*))?$/u.exec(member.path) ?? [];
    const plain =
      typeof member.data === "string"
        ? Buffer.from(member.data, "utf8")
        : member.data;
    let stored = plain;
    if (member.decompressor !== undefined) {
      const body = deflateSync(plain);
      const header = Buffer.alloc(29);
      write32(header, 0, 0xcafefafa, little);
      write64(header, 4, body.length, little);
      write64(header, 12, member.intermediateSize ?? plain.length, little);
      write32(header, 20, string(member.decompressor), little);
      write32(header, 24, 0xffffffff, little);
      header[28] = member.terminal === false ? 0 : 1;
      stored = Buffer.concat([header, body]);
    }
    locate({
      1: string(member.module ?? ""),
      2: string(parent),
      3: string(base),
      4: string(extension),
      5: store(stored),
      6: member.decompressor === undefined ? 0 : stored.length,
      7: plain.length,
      ...member.attributes,
    });
  }
  if (options.tree === true) {
    const module = locate({
      1: string("modules"),
      3: string("java.base"),
      5: store(u32(0)),
      7: 4,
    });
    const modules = locate({
      3: string("/modules"),
      5: store(u32(module)),
      7: 4,
    });
    const packages = locate({ 3: string("/packages"), 5: contentBytes });
    store(Buffer.concat((options.treeRoot ?? [modules, packages]).map(u32)));
  }
  const used = slots.length;
  for (let index = 0; index < (options.unusedSlots ?? 0); index++)
    slots.push(0);
  const [major, minor] = options.version ?? [1, 0];
  return Buffer.concat([
    ...[
      0xcafedada,
      major * 0x10000 + minor,
      0,
      options.resourceCount ?? used,
      slots.length,
      locationsBytes,
      stringsBytes,
    ].map(u32),
    Buffer.alloc(slots.length * 4),
    ...slots.map(u32),
    ...locations,
    ...strings,
    ...content,
  ]);
};
