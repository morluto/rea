export interface VpkFixtureEntry {
  readonly extension: string;
  readonly directory: string;
  readonly name: string;
  readonly preload?: Buffer;
  readonly data?: Buffer;
  readonly archive?: number;
  readonly crc32?: number;
  readonly dataOffset?: number;
  readonly terminator?: number;
}

export interface VpkFixtureOptions {
  readonly version?: number;
  readonly leadingTree?: string;
  readonly trailingTreeBytes?: number;
}

export const VPK_FIXTURE_ENTRIES: readonly VpkFixtureEntry[] = [
  {
    extension: "txt",
    directory: "scripts/items",
    name: "readme",
    data: Buffer.from("embedded text"),
    crc32: 0x1122_3344,
  },
  {
    extension: "vmt",
    directory: "materials",
    name: "wall",
    preload: Buffer.from("LightmappedGeneric"),
    crc32: 0x5566_7788,
  },
  {
    extension: "vtf",
    directory: "materials",
    name: "wall",
    preload: Buffer.from("VTF\0"),
    data: Buffer.from("pixels"),
  },
  {
    extension: "mdl",
    directory: "models",
    name: "crate",
    preload: Buffer.from("IDST"),
    data: Buffer.alloc(100),
    archive: 3,
    dataOffset: 0x200,
  },
  { extension: " ", directory: " ", name: "LICENSE", data: Buffer.from("MIT") },
];

const groupBy = <T>(rows: readonly T[], key: (row: T) => string) => {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group === undefined) groups.set(key(row), [row]);
    else group.push(row);
  }
  return groups;
};

export const vpk = (
  entries: readonly VpkFixtureEntry[] = VPK_FIXTURE_ENTRIES,
  options: VpkFixtureOptions = {},
): Buffer => {
  const version = options.version ?? 2;
  const parts: Buffer[] = [Buffer.from(options.leadingTree ?? "")];
  const data: Buffer[] = [];
  let dataBytes = 0;
  const text = (value: string): void => {
    parts.push(Buffer.from(`${value}\0`));
  };
  for (const [extension, byExtension] of groupBy(
    entries,
    (row) => row.extension,
  )) {
    text(extension);
    for (const [directory, rows] of groupBy(
      byExtension,
      (row) => row.directory,
    )) {
      text(directory);
      for (const row of rows) {
        text(row.name);
        const record = Buffer.alloc(18);
        record.writeUInt32LE(row.crc32 ?? 0, 0);
        record.writeUInt16LE(row.preload?.length ?? 0, 4);
        record.writeUInt16LE(row.archive ?? 0x7fff, 6);
        record.writeUInt32LE(row.dataOffset ?? dataBytes, 8);
        record.writeUInt32LE(row.data?.length ?? 0, 12);
        record.writeUInt16LE(row.terminator ?? 0xffff, 16);
        parts.push(record, row.preload ?? Buffer.alloc(0));
        if (row.archive === undefined && row.data !== undefined) {
          data.push(row.data);
          dataBytes += row.data.length;
        }
      }
      text("");
    }
    text("");
  }
  text("");
  parts.push(Buffer.alloc(options.trailingTreeBytes ?? 0));
  const tree = Buffer.concat(parts);
  const header = Buffer.alloc(version === 2 ? 28 : 12);
  header.writeUInt32LE(0x55aa_1234, 0);
  header.writeUInt32LE(version, 4);
  header.writeUInt32LE(tree.length, 8);
  if (version === 2) {
    header.writeUInt32LE(dataBytes, 12);
    header.writeUInt32LE(48, 20);
  }
  return Buffer.concat([
    header,
    tree,
    ...data,
    Buffer.alloc(version === 2 ? 48 : 0, 0xee),
  ]);
};
