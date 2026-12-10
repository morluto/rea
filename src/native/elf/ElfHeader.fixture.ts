import { write16, write32 } from "../BinaryInteger.fixture.js";

/** Write the ELF identification, type, machine and version of a synthetic fixture. */
export const writeElfFixturePrefix = (
  bytes: Buffer,
  bits: 32 | 64,
  little: boolean,
  type: number,
  machine: number,
): void => {
  bytes.writeUInt32LE(0x464c457f, 0);
  bytes[4] = bits === 64 ? 2 : 1;
  bytes[5] = little ? 1 : 2;
  bytes[6] = 1;
  write16(bytes, 16, type, little);
  write16(bytes, 18, machine, little);
  write32(bytes, 20, 1, little);
};
