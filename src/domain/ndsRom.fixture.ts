import { NDS_LOGO_CRC, ndsCrc16 } from "./ndsRom.js";

export const NDS_FIXTURE = {
  arm9: { offset: 0x4000, size: 0x100, ram: 0x0200_0000, entry: 0x0200_0800 },
  arm7: { offset: 0x4100, size: 0x80, ram: 0x0238_0000, entry: 0x0238_0000 },
  arm9OverlayTable: 0x4180,
  fnt: 0x41a0,
  fntSize: 0x40,
  fat: 0x41e0,
  files: 0x4200,
} as const;

export const NDS_FIXTURE_FILES = {
  overlay: Buffer.alloc(0x40, 0xee),
  readme: Buffer.from("hello from a synthetic DS ROM\n", "latin1"),
  asset: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
} as const;

let logoTail: number | undefined;
const solveLogoTail = (): number => {
  if (logoTail !== undefined) return logoTail;
  const area = Buffer.alloc(156);
  for (let value = 0; value <= 0xffff; value++) {
    area.writeUInt16LE(value, 154);
    if (ndsCrc16(area) === NDS_LOGO_CRC) return (logoTail = value);
  }
  throw new Error("no logo tail solves the CRC");
};

export const resealNdsHeader = (rom: Buffer): Buffer => {
  rom.writeUInt16LE(ndsCrc16(rom.subarray(0, 0x15e)), 0x15e);
  return rom;
};

export const ndsRomFixture = ({
  overlays = true,
}: { readonly overlays?: boolean } = {}): Buffer => {
  const layout = NDS_FIXTURE;
  const files = [
    NDS_FIXTURE_FILES.overlay,
    NDS_FIXTURE_FILES.readme,
    NDS_FIXTURE_FILES.asset,
  ];
  const fileOffsets: number[] = [];
  let cursor: number = layout.files;
  for (const file of files) {
    fileOffsets.push(cursor);
    cursor += file.length;
  }
  const rom = Buffer.alloc(cursor);
  rom.write("REA TEST", 0, "latin1");
  rom.write("REAE", 0x0c, "latin1");
  rom.write("01", 0x10, "latin1");
  rom[0x12] = 0;
  rom[0x14] = 0;
  rom[0x1e] = 1;
  for (const [at, binary] of [
    [0x20, layout.arm9],
    [0x30, layout.arm7],
  ] as const) {
    rom.writeUInt32LE(binary.offset, at);
    rom.writeUInt32LE(binary.entry, at + 4);
    rom.writeUInt32LE(binary.ram, at + 8);
    rom.writeUInt32LE(binary.size, at + 12);
    rom.fill(
      at === 0x20 ? 0x99 : 0x77,
      binary.offset,
      binary.offset + binary.size,
    );
  }
  rom.writeUInt32LE(layout.fnt, 0x40);
  rom.writeUInt32LE(layout.fntSize, 0x44);
  rom.writeUInt32LE(layout.fat, 0x48);
  rom.writeUInt32LE(files.length * 8, 0x4c);
  rom.writeUInt32LE(overlays ? layout.arm9OverlayTable : 0, 0x50);
  rom.writeUInt32LE(overlays ? 32 : 0, 0x54);
  rom.writeUInt32LE(cursor, 0x80);
  rom.writeUInt32LE(0x4000, 0x84);
  rom.writeUInt16LE(solveLogoTail(), 0xc0 + 154);
  rom.writeUInt16LE(NDS_LOGO_CRC, 0x15c);

  if (overlays) {
    const table = layout.arm9OverlayTable;
    rom.writeUInt32LE(0, table);
    rom.writeUInt32LE(0x0210_0000, table + 4);
    rom.writeUInt32LE(0x40, table + 8);
    rom.writeUInt32LE(0x10, table + 12);
    rom.writeUInt32LE(0x0210_0020, table + 16);
    rom.writeUInt32LE(0x0210_0024, table + 20);
    rom.writeUInt32LE(0, table + 24);
  }

  const fnt = layout.fnt;
  const rootSub = 16;
  const root = Buffer.concat([
    Buffer.from([10]),
    Buffer.from("readme.txt", "latin1"),
    Buffer.from([0x80 | 4]),
    Buffer.from("data", "latin1"),
    Buffer.from([0x01, 0xf0, 0]),
  ]);
  const dataSub = rootSub + root.length;
  const data = Buffer.concat([
    Buffer.from([5]),
    Buffer.from("a.bin", "latin1"),
    Buffer.from([0]),
  ]);
  rom.writeUInt32LE(rootSub, fnt);
  rom.writeUInt16LE(1, fnt + 4);
  rom.writeUInt16LE(2, fnt + 6);
  rom.writeUInt32LE(dataSub, fnt + 8);
  rom.writeUInt16LE(2, fnt + 12);
  rom.writeUInt16LE(0xf000, fnt + 14);
  root.copy(rom, fnt + rootSub);
  data.copy(rom, fnt + dataSub);

  files.forEach((file, index) => {
    const start = fileOffsets[index]!;
    rom.writeUInt32LE(start, layout.fat + index * 8);
    rom.writeUInt32LE(start + file.length, layout.fat + index * 8 + 4);
    file.copy(rom, start);
  });
  return resealNdsHeader(rom);
};

export const NDS_BANNER_SIZES = {
  1: 0x840,
  2: 0x940,
  3: 0xa40,
  0x103: 0x23c0,
} as const;

export const ndsBannerFixture = (
  version: keyof typeof NDS_BANNER_SIZES = 1,
): Buffer => {
  const banner = Buffer.alloc(NDS_BANNER_SIZES[version], 0x42);
  banner.writeUInt16LE(version, 0);
  const crcRanges = [
    { field: 2, end: 0x840 },
    { field: 4, end: 0x940 },
    { field: 6, end: 0xa40 },
  ];
  for (const { field, end } of crcRanges)
    if (end <= banner.length)
      banner.writeUInt16LE(ndsCrc16(banner.subarray(0x20, end)), field);
  if (version === 0x103)
    banner.writeUInt16LE(ndsCrc16(banner.subarray(0x1240, 0x23c0)), 8);
  return banner;
};

export const ndsRomWithBanner = (
  version: keyof typeof NDS_BANNER_SIZES = 1,
): Buffer => {
  const base = ndsRomFixture();
  const rom = Buffer.concat([base, ndsBannerFixture(version)]);
  rom.writeUInt32LE(base.length, 0x68);
  rom.writeUInt32LE(rom.length, 0x80);
  return resealNdsHeader(rom);
};

export const ndsDirectoryChainFnt = (depth: number): Buffer => {
  const directoryCount = depth + 1;
  const mainBytes = directoryCount * 8;
  const subtables: Buffer[] = [];
  const subtableOffsets: number[] = [];
  let cursor = mainBytes;
  for (let level = 0; level < depth; level++) {
    subtableOffsets.push(cursor);
    const name = Buffer.from(`d${String(level).padStart(2, "0")}`, "latin1");
    const sub = Buffer.alloc(1 + name.length + 2 + 1);
    sub[0] = 0x80 | name.length;
    name.copy(sub, 1);
    sub.writeUInt16LE(0xf000 + level + 1, 1 + name.length);
    sub[sub.length - 1] = 0;
    subtables.push(sub);
    cursor += sub.length;
  }
  subtableOffsets.push(cursor);
  subtables.push(Buffer.from([0]));
  cursor += 1;

  const fnt = Buffer.alloc(cursor);
  for (let index = 0; index < directoryCount; index++) {
    fnt.writeUInt32LE(subtableOffsets[index]!, index * 8);
    fnt.writeUInt16LE(0, index * 8 + 4);
    fnt.writeUInt16LE(
      index === 0 ? directoryCount : 0xf000 + index - 1,
      index * 8 + 6,
    );
  }
  Buffer.concat(subtables).copy(fnt, mainBytes);
  return fnt;
};
