/**
 * Synthetic Chromium resource packs, laid out as Chromium's
 * `tools/grit/grit/format/data_pack.py` writes them. Offsets are computed
 * here from that writer rather than taken from the parser.
 */
export interface ChromiumPakFixtureOptions {
  readonly version?: 4 | 5;
  readonly encoding?: number;
  /** `[id, bytes]` in table order. */
  readonly resources?: readonly (readonly [number, Buffer])[];
  /** `[alias id, resource index]` in table order (version 5 only). */
  readonly aliases?: readonly (readonly [number, number])[];
  /** Bytes appended after the last resource. */
  readonly trailing?: Buffer;
}

export const CHROMIUM_PAK_FIXTURE_RESOURCES: readonly (readonly [
  number,
  Buffer,
])[] = [
  [101, Buffer.from("<html>first</html>")],
  // Chromium's brotli header: the magic, then a 6-byte little-endian size.
  [205, Buffer.from([0x1e, 0x9b, 0x34, 0x12, 0, 0, 0, 0, 0xaa, 0xbb])],
  [307, Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 3, 0xcc])],
  [409, Buffer.alloc(0)],
];

export const chromiumPak = (
  options: ChromiumPakFixtureOptions = {},
): Buffer => {
  const version = options.version ?? 5;
  const resources = options.resources ?? CHROMIUM_PAK_FIXTURE_RESOURCES;
  const aliases = options.aliases ?? (version === 5 ? [[150, 0] as const] : []);
  const header = Buffer.alloc(version === 5 ? 12 : 9);
  header.writeUInt32LE(version, 0);
  if (version === 5) {
    header[4] = options.encoding ?? 1;
    header.writeUInt16LE(resources.length, 8);
    header.writeUInt16LE(aliases.length, 10);
  } else {
    header.writeUInt32LE(resources.length, 4);
    header[8] = options.encoding ?? 1;
  }
  const table = Buffer.alloc((resources.length + 1) * 6);
  const aliasTable = Buffer.alloc(aliases.length * 4);
  let offset = header.length + table.length + aliasTable.length;
  resources.forEach(([id, bytes], index) => {
    table.writeUInt16LE(id, index * 6);
    table.writeUInt32LE(offset, index * 6 + 2);
    offset += bytes.length;
  });
  table.writeUInt32LE(offset, resources.length * 6 + 2);
  aliases.forEach(([id, index], at) => {
    aliasTable.writeUInt16LE(id, at * 4);
    aliasTable.writeUInt16LE(index, at * 4 + 2);
  });
  return Buffer.concat([
    header,
    table,
    aliasTable,
    ...resources.map(([, bytes]) => bytes),
    options.trailing ?? Buffer.alloc(0),
  ]);
};

/** Offset of resource table entry `index`'s offset field. */
export const chromiumPakOffsetField = (version: 4 | 5, index: number): number =>
  (version === 5 ? 12 : 9) + index * 6 + 2;
