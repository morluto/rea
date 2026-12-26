import { writePeFixtureHeaders } from "./peFixtureHeaders.js";

export const rawFiller = (size: number, seed = 1): Buffer => {
  const bytes = Buffer.alloc(size);
  let state = seed;
  for (let index = 0; index < size; index++) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    bytes[index] = state >>> 24;
  }
  return bytes;
};

export const rawPeImage = (sectionBytes = 0x200): Buffer => {
  const bytes = Buffer.alloc(0x200 + sectionBytes, 0x11);
  bytes.fill(0, 0, 0x200);
  writePeFixtureHeaders(bytes, true, ".text", sectionBytes, {
    sectionRva: 0x1000,
    sectionOffset: 0x200,
    headerBytes: 0x200,
  });
  return bytes;
};

export const rawDxbcContainer = (size = 0x100): Buffer => {
  const bytes = Buffer.alloc(size, 0x22);
  bytes.write("DXBC", 0, "ascii");
  bytes.writeUInt32LE(1, 20);
  bytes.writeUInt32LE(size, 24);
  bytes.writeUInt32LE(0, 28);
  return bytes;
};

export const rawSpirvModule = (): Buffer => {
  const bytes = Buffer.alloc(0x40, 0x33);
  bytes.writeUInt32LE(0x07230203, 0);
  bytes.writeUInt32LE(0x00010500, 4);
  bytes.writeUInt32LE(0, 8);
  bytes.writeUInt32LE(8, 12);
  bytes.writeUInt32LE(0, 16);
  return bytes;
};

export const rawElfImage = (): Buffer => {
  const bytes = Buffer.alloc(64);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  bytes.writeUInt16LE(2, 16);
  bytes.writeUInt16LE(62, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeUInt16LE(64, 52);
  return bytes;
};

export const rawMachoImage = (): Buffer => {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(0x01000007, 4);
  bytes.writeUInt32LE(3, 8);
  bytes.writeUInt32LE(2, 12);
  return bytes;
};

export const RAW_EMBEDDED_OFFSETS = {
  pe: 0x3000,
  dxbc: 0xd000,
  spirv: 0xe000,
} as const;

export const rawEmbeddedImages = (): Buffer => {
  const bytes = rawFiller(0x10000);
  rawPeImage().copy(bytes, RAW_EMBEDDED_OFFSETS.pe);
  rawDxbcContainer().copy(bytes, RAW_EMBEDDED_OFFSETS.dxbc);
  rawSpirvModule().copy(bytes, RAW_EMBEDDED_OFFSETS.spirv);
  return bytes;
};
