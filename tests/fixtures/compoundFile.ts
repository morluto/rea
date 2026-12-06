/**
 * A minimal version-3 OLE compound file for tests: the 512-byte header, one FAT
 * sector and a directory sector. Sizes and offsets are fixed at the one-sector
 * layout small fixtures need, so every declared stream is one sector or less.
 */
export interface CompoundFileEntry {
  readonly name: string;
  /** A declared type byte; values past the defined ones are modeled records. */
  readonly type: number;
  readonly start: number;
  readonly size: number;
  readonly left?: number;
  readonly right?: number;
  readonly child?: number;
}

export const compoundFile = (options: {
  readonly entries: readonly CompoundFileEntry[];
  readonly fat?: readonly number[];
  readonly totalSectors?: number;
}): Buffer => {
  const SECTOR = 512;
  const END = 0xffff_fffe;
  const FREE = 0xffff_ffff;
  const fat = options.fat ?? [END, END, END, END];
  const totalSectors = options.totalSectors ?? 10;
  const file = Buffer.alloc((totalSectors + 1) * SECTOR);
  Buffer.from("d0cf11e0a1b11ae1", "hex").copy(file, 0);
  file.writeUInt16LE(0x003e, 0x18);
  file.writeUInt16LE(3, 0x1a);
  file.writeUInt16LE(0xfffe, 0x1c);
  file.writeUInt16LE(9, 0x1e);
  file.writeUInt16LE(6, 0x20);
  file.writeUInt32LE(1, 0x2c);
  file.writeUInt32LE(1, 0x30);
  file.writeUInt32LE(4096, 0x38);
  file.writeUInt32LE(END, 0x3c);
  file.writeUInt32LE(0, 0x40);
  file.writeUInt32LE(END, 0x44);
  file.writeUInt32LE(0, 0x48);
  for (let index = 0; index < 109; index += 1)
    file.writeUInt32LE(index === 0 ? 0 : FREE, 0x4c + index * 4);
  // Sector 0 holds the FAT, sector 1 the directory stream.
  for (let index = 0; index < 128; index += 1)
    file.writeUInt32LE(fat[index] ?? FREE, SECTOR + index * 4);
  options.entries.forEach((entry, index) => {
    const base = 2 * SECTOR + index * 128;
    const name = Buffer.from(`${entry.name}\0`, "utf16le");
    name.copy(file, base);
    file.writeUInt16LE(name.length, base + 0x40);
    file.writeUInt8(entry.type, base + 0x42);
    file.writeUInt32LE(entry.left ?? FREE, base + 0x44);
    file.writeUInt32LE(entry.right ?? FREE, base + 0x48);
    file.writeUInt32LE(entry.child ?? FREE, base + 0x4c);
    file.writeUInt32LE(entry.start, base + 0x74);
    file.writeBigUInt64LE(BigInt(entry.size), base + 0x78);
  });
  return file;
};

/** The root storage record followed by the entries it can reach. */
export const compoundFileWithRoot = (
  child: number | undefined,
  extra: readonly CompoundFileEntry[],
): readonly CompoundFileEntry[] => [
  {
    name: "Root Entry",
    type: 5,
    start: 0xffff_fffe,
    size: 0,
    ...(child === undefined ? {} : { child }),
  },
  ...extra,
];
