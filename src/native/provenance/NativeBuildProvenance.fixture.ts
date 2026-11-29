/** Minimal synthetic images for build-provenance tests. Not loadable programs. */

export interface ElfProvenanceSection {
  readonly name: string;
  readonly type: number;
  readonly data: Buffer;
  readonly flags?: number;
}

/** ELF32 little-endian image: section headers only, no program headers. */
export const elfProvenanceFixture = (
  sections: readonly ElfProvenanceSection[],
  machine = 40,
): Buffer => {
  const names = ["", ...sections.map((s) => s.name), ".shstrtab"];
  const nameOffsets: number[] = [];
  let strtab = Buffer.alloc(0);
  for (const name of names) {
    nameOffsets.push(strtab.length);
    strtab = Buffer.concat([strtab, Buffer.from(`${name}\0`, "latin1")]);
  }
  const header = 52;
  const blobs = [...sections.map((s) => s.data), strtab];
  const offsets: number[] = [];
  let cursor = header;
  for (const blob of blobs) {
    offsets.push(cursor);
    cursor += blob.length;
  }
  cursor = (cursor + 3) & ~3;
  const shoff = cursor;
  const count = blobs.length + 1;
  const bytes = Buffer.alloc(shoff + count * 40);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1], 0);
  bytes.writeUInt16LE(2, 16); // ET_EXEC
  bytes.writeUInt16LE(machine, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeUInt32LE(shoff, 32);
  bytes.writeUInt16LE(header, 40);
  bytes.writeUInt16LE(32, 42);
  bytes.writeUInt16LE(40, 46);
  bytes.writeUInt16LE(count, 48);
  bytes.writeUInt16LE(count - 1, 50);
  blobs.forEach((blob, index) => {
    const offset = offsets[index] ?? 0;
    blob.copy(bytes, offset);
    const entry = shoff + (index + 1) * 40;
    const section = sections[index];
    bytes.writeUInt32LE(nameOffsets[index + 1] ?? 0, entry);
    bytes.writeUInt32LE(section?.type ?? 3, entry + 4);
    bytes.writeUInt32LE(section?.flags ?? 0, entry + 8);
    bytes.writeUInt32LE(offset, entry + 16);
    bytes.writeUInt32LE(blob.length, entry + 20);
    bytes.writeUInt32LE(1, entry + 32);
  });
  return bytes;
};

const uleb = (value: number): number[] => {
  const out: number[] = [];
  let rest = value;
  do {
    const byte = rest & 0x7f;
    rest >>>= 7;
    out.push(rest === 0 ? byte : byte | 0x80);
  } while (rest !== 0);
  return out;
};

export type ArmAttribute =
  | { readonly tag: number; readonly number: number; readonly text?: string }
  | { readonly tag: number; readonly text: string }
  /** Value bytes written as given, for encodings `uleb` cannot produce. */
  | { readonly tag: number; readonly raw: readonly number[] };

/** `.ARM.attributes` with one "aeabi" subsection holding one file scope. */
export const armAttributesSection = (
  attributes: readonly ArmAttribute[],
): Buffer => {
  const body = Buffer.from(
    attributes.flatMap((entry) => [
      ...uleb(entry.tag),
      ...("raw" in entry ? entry.raw : []),
      ...("number" in entry ? uleb(entry.number) : []),
      ...(!("text" in entry) || entry.text === undefined
        ? []
        : Buffer.from(`${entry.text}\0`, "latin1")),
    ]),
  );
  const scope = Buffer.alloc(5 + body.length);
  scope[0] = 1;
  scope.writeUInt32LE(scope.length, 1);
  body.copy(scope, 5);
  const vendor = Buffer.from("aeabi\0", "latin1");
  const subsection = Buffer.alloc(4 + vendor.length + scope.length);
  subsection.writeUInt32LE(subsection.length, 0);
  vendor.copy(subsection, 4);
  scope.copy(subsection, 4 + vendor.length);
  return Buffer.concat([Buffer.from("A", "latin1"), subsection]);
};

/** PE32 image with an optional Rich header and the given linker version. */
export const peProvenanceFixture = (options: {
  readonly rich?: readonly { product: number; build: number; count: number }[];
  readonly linker?: readonly [number, number];
  readonly data?: Buffer;
  /** DOS stub bytes written at 0x40; the Rich header and PE header follow. */
  readonly stub?: Buffer;
}): Buffer => {
  const richStart = 0x40 + (options.stub?.length ?? 0x40);
  const richBytes =
    options.rich === undefined ? 0 : 16 + options.rich.length * 8 + 8;
  const peOffset = Math.max(0x100, (richStart + richBytes + 0xf) & ~0xf);
  const optionalSize = 0xe0;
  const sectionTable = peOffset + 24 + optionalSize;
  const raw = Math.max(0x400, (sectionTable + 40 + 0x1ff) & ~0x1ff);
  const data = options.data ?? Buffer.alloc(16);
  const rawSize = (data.length + 0x1ff) & ~0x1ff;
  const bytes = Buffer.alloc(raw + rawSize);
  bytes.write("MZ", 0, "latin1");
  bytes.writeUInt32LE(peOffset, 0x3c);
  options.stub?.copy(bytes, 0x40);
  if (options.rich !== undefined) {
    const key = 0x5a5a1234;
    let at = richStart;
    bytes.writeUInt32LE((0x536e6144 ^ key) >>> 0, at);
    for (let pad = 1; pad <= 3; pad += 1)
      bytes.writeUInt32LE(key, at + pad * 4);
    at += 16;
    for (const entry of options.rich) {
      bytes.writeUInt32LE(
        (((entry.product << 16) | entry.build) ^ key) >>> 0,
        at,
      );
      bytes.writeUInt32LE((entry.count ^ key) >>> 0, at + 4);
      at += 8;
    }
    bytes.write("Rich", at, "latin1");
    bytes.writeUInt32LE(key, at + 4);
  }
  bytes.write("PE\0\0", peOffset, "latin1");
  bytes.writeUInt16LE(0x14c, peOffset + 4);
  bytes.writeUInt16LE(1, peOffset + 6);
  bytes.writeUInt16LE(optionalSize, peOffset + 20);
  bytes.writeUInt16LE(0x102, peOffset + 22);
  const optional = peOffset + 24;
  bytes.writeUInt16LE(0x10b, optional);
  bytes[optional + 2] = options.linker?.[0] ?? 14;
  bytes[optional + 3] = options.linker?.[1] ?? 38;
  bytes.writeUInt32LE(0x1000, optional + 16);
  bytes.writeUInt32LE(0x400000, optional + 28);
  bytes.writeUInt32LE(0x1000, optional + 32);
  bytes.writeUInt32LE(0x200, optional + 36);
  bytes.writeUInt16LE(6, optional + 40);
  bytes.writeUInt16LE(6, optional + 48);
  bytes.writeUInt32LE(0x2000, optional + 56);
  bytes.writeUInt32LE(raw, optional + 60);
  bytes.writeUInt16LE(3, optional + 68);
  bytes.writeUInt32LE(16, optional + 92);
  bytes.write(".rdata", sectionTable, "latin1");
  bytes.writeUInt32LE(data.length, sectionTable + 8);
  bytes.writeUInt32LE(0x1000, sectionTable + 12);
  bytes.writeUInt32LE(rawSize, sectionTable + 16);
  bytes.writeUInt32LE(raw, sectionTable + 20);
  bytes.writeUInt32LE(0x40000040, sectionTable + 36);
  data.copy(bytes, raw);
  return bytes;
};

/** Thin little-endian 64-bit Mach-O with one LC_BUILD_VERSION. */
export const machoProvenanceFixture = (options: {
  readonly platform: number;
  readonly minos: number;
  readonly sdk: number;
  readonly tools: readonly { tool: number; version: number }[];
  readonly declaredTools?: number;
}): Buffer => {
  const command = 24 + options.tools.length * 8;
  const bytes = Buffer.alloc(32 + command + 16);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(0x0100000c, 4); // CPU_TYPE_ARM64
  bytes.writeUInt32LE(2, 12); // MH_EXECUTE
  bytes.writeUInt32LE(1, 16);
  bytes.writeUInt32LE(command, 20);
  const at = 32;
  bytes.writeUInt32LE(0x32, at);
  bytes.writeUInt32LE(command, at + 4);
  bytes.writeUInt32LE(options.platform, at + 8);
  bytes.writeUInt32LE(options.minos, at + 12);
  bytes.writeUInt32LE(options.sdk, at + 16);
  bytes.writeUInt32LE(options.declaredTools ?? options.tools.length, at + 20);
  options.tools.forEach((entry, index) => {
    bytes.writeUInt32LE(entry.tool, at + 24 + index * 8);
    bytes.writeUInt32LE(entry.version, at + 28 + index * 8);
  });
  return bytes;
};

/** Thin little-endian 64-bit Mach-O holding the given load commands as written. */
export const machoCommandsFixture = (
  commands: readonly { readonly command: number; readonly body: Buffer }[],
  cpuType = 0x0100000c, // CPU_TYPE_ARM64
): Buffer => {
  const framed = commands.map(({ command, body }) => {
    const frame = Buffer.alloc(8 + body.length);
    frame.writeUInt32LE(command, 0);
    frame.writeUInt32LE(frame.length, 4);
    body.copy(frame, 8);
    return frame;
  });
  const table = Buffer.concat(framed);
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(cpuType, 4);
  header.writeUInt32LE(2, 12); // MH_EXECUTE
  header.writeUInt32LE(commands.length, 16);
  header.writeUInt32LE(table.length, 20);
  return Buffer.concat([header, table, Buffer.alloc(16)]);
};
