import { elf32RelativeInitializers } from "../../src/native/initializers/NativeInitializers.fixture.js";

export const elf32RelAddends = (): Buffer => {
  const bytes = elf32RelativeInitializers();
  bytes.writeUInt16LE(1, 16);
  bytes.writeUInt32LE(0, 28);
  bytes.writeUInt16LE(0, 42);
  bytes.writeUInt16LE(0, 44);
  bytes.set([0x90, 0xc3, 0x90], 0x80);
  bytes.writeUInt32LE(0xffffffff, 0x100);
  bytes.writeUInt32LE(1, 0x104);
  bytes.writeUInt32LE(0, 0x108);
  for (let index = 0; index < 3; index++) {
    bytes.writeUInt32LE(index * 4, 0x180 + index * 8);
    bytes.writeUInt32LE(0x101, 0x184 + index * 8);
  }
  bytes.writeUInt32LE(1, 0x1b4);
  bytes.writeUInt32LE(2, 0x1b8);
  Buffer.from("marker\0").copy(bytes, 0x1d1);
  const section = (index: number) => 0x280 + index * 40;
  bytes.writeUInt32LE(0, section(1) + 12);
  bytes.writeUInt32LE(3, section(1) + 20);
  bytes.writeUInt32LE(0, section(2) + 12);
  bytes.writeUInt32LE(12, section(2) + 20);
  bytes.writeUInt32LE(0, section(4) + 8);
  bytes.writeUInt32LE(0, section(4) + 12);
  bytes.writeUInt32LE(24, section(4) + 20);
  bytes.writeUInt32LE(5, section(4) + 24);
  bytes.writeUInt32LE(2, section(4) + 28);
  bytes.writeUInt32LE(1, section(5) + 28);
  bytes.writeUInt32LE(8, section(6) + 20);
  return bytes;
};
