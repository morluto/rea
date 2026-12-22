export interface XbeFixtureOptions {
  readonly fileBytes?: number;
  readonly headersBytes?: number;
  readonly sectionCount?: number;
  readonly certificateAddress?: number;
  readonly certificateBytes?: number;
  readonly entryKey?: number;
  readonly titleName?: Buffer;
  readonly dataAddress?: number;
  readonly dataRawBytes?: number;
  readonly debugFilenameAddress?: number;
  readonly gapByte?: number;
}

export const XBE_FIXTURE_BASE = 0x0001_0000;
export const XBE_FIXTURE_ENTRY = 0x0001_1040;
export const XBE_FIXTURE_TITLE_ID = 0x4d53_0004;

export const xbe = (options: XbeFixtureOptions = {}): Buffer => {
  const image = Buffer.alloc(0x1a00);
  image.write("XBEH", 0x000, "latin1");
  for (let at = 0x004; at < 0x104; at++) image[at] = 0x5a;
  image.writeUInt32LE(XBE_FIXTURE_BASE, 0x104);
  image.writeUInt32LE(options.headersBytes ?? 0x1000, 0x108);
  image.writeUInt32LE(0x3000, 0x10c);
  image.writeUInt32LE(0x178, 0x110);
  image.writeUInt32LE(0x3f1c_2a77, 0x114);
  image.writeUInt32LE(options.certificateAddress ?? 0x0001_0180, 0x118);
  image.writeUInt32LE(options.sectionCount ?? 2, 0x11c);
  image.writeUInt32LE(0x0001_0350, 0x120);
  image.writeUInt32LE(0x0000_0005, 0x124);
  image.writeUInt32LE(
    (XBE_FIXTURE_ENTRY ^ (options.entryKey ?? 0xa8fc_57ab)) >>> 0,
    0x128,
  );
  image.writeUInt32LE(0x0001_2100, 0x12c);
  image.writeUInt32LE(options.debugFilenameAddress ?? 0x0001_0500, 0x150);
  image.writeUInt32LE((0x0001_2000 ^ 0x5b6d_40b6) >>> 0, 0x158);
  image.writeUInt32LE(2, 0x160);
  image.writeUInt32LE(0x0001_0480, 0x164);

  image.writeUInt32LE(options.certificateBytes ?? 0x1d0, 0x180);
  image.writeUInt32LE(0x3f1c_2a00, 0x184);
  image.writeUInt32LE(XBE_FIXTURE_TITLE_ID, 0x188);
  (options.titleName ?? Buffer.from("Test Title", "utf16le")).copy(
    image,
    0x18c,
  );
  image.writeUInt32LE(0x0000_0002, 0x21c);
  image.writeUInt32LE(0x0000_0007, 0x220);
  image.writeUInt32LE(0x0000_0003, 0x224);
  image.writeUInt32LE(0x0000_0001, 0x228);
  image.writeUInt32LE(0x0000_0010, 0x22c);
  for (let at = 0x230; at < 0x350; at++) image[at] = 0xcc;

  const section = (
    at: number,
    flags: number,
    address: number,
    size: number,
    raw: number,
    rawSize: number,
    name: number,
  ): void => {
    image.writeUInt32LE(flags, at);
    image.writeUInt32LE(address, at + 0x04);
    image.writeUInt32LE(size, at + 0x08);
    image.writeUInt32LE(raw, at + 0x0c);
    image.writeUInt32LE(rawSize, at + 0x10);
    image.writeUInt32LE(name, at + 0x14);
  };
  section(0x350, 0x06, 0x0001_1000, 0x900, 0x1000, 0x800, 0x0001_0400);
  section(
    0x388,
    0x03,
    options.dataAddress ?? 0x0001_2000,
    0x400,
    0x1800,
    options.dataRawBytes ?? 0x200,
    0x0001_0408,
  );
  image.write(".text\0", 0x400, "latin1");
  image.write(".data\0", 0x408, "latin1");

  image.write("XAPILIB\0", 0x480, "latin1");
  image.writeUInt16LE(1, 0x488);
  image.writeUInt16LE(0, 0x48a);
  image.writeUInt16LE(5849, 0x48c);
  image.writeUInt16LE((2 << 13) | 1, 0x48e);
  image.write("D3D8\0", 0x490, "latin1");
  image.writeUInt16LE(1, 0x498);
  image.writeUInt16LE(0, 0x49a);
  image.writeUInt16LE(5849, 0x49c);
  image.writeUInt16LE(0x8000 | (1 << 13), 0x49e);

  image.write("default.exe\0", 0x500, "latin1");
  image[0x800] = options.gapByte ?? 0;
  for (let at = 0x1000; at < 0x1a00; at++) image[at] = at & 0xff;
  return image.subarray(0, options.fileBytes ?? image.length);
};
