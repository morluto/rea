/**
 * A thin arm64 executable whose __TEXT segment maps file 0x0-0x8000 at VM
 * 0x100000000 and whose LC_ENCRYPTION_INFO_64 marks file 0x4000-0x8000
 * (VM 0x100004000-0x100008000) with `cryptid`.
 */
export const encryptedMacho = (cryptid: number): Buffer => {
  const image = Buffer.alloc(0x8000);
  image.writeUInt32LE(0xfeedfacf, 0);
  image.writeUInt32LE(0x0100000c, 4);
  image.writeUInt32LE(2, 12);
  image.writeUInt32LE(2, 16);
  image.writeUInt32LE(72 + 24, 20);
  const segment = 32;
  image.writeUInt32LE(0x19, segment);
  image.writeUInt32LE(72, segment + 4);
  image.write("__TEXT", segment + 8, "latin1");
  image.writeBigUInt64LE(0x100000000n, segment + 24);
  image.writeBigUInt64LE(0x8000n, segment + 32);
  image.writeBigUInt64LE(0n, segment + 40);
  image.writeBigUInt64LE(0x8000n, segment + 48);
  const encryption = segment + 72;
  image.writeUInt32LE(0x2c, encryption);
  image.writeUInt32LE(24, encryption + 4);
  image.writeUInt32LE(0x4000, encryption + 8);
  image.writeUInt32LE(0x4000, encryption + 12);
  image.writeUInt32LE(cryptid, encryption + 16);
  return image;
};

/** Input file offset of the arm64 slice in {@link encryptedUniversalMacho}. */
export const ENCRYPTED_UNIVERSAL_SLICE_OFFSET = 0x4000;

/** A one-slice FAT container holding {@link encryptedMacho} at 0x4000. */
export const encryptedUniversalMacho = (cryptid: number): Buffer => {
  const slice = encryptedMacho(cryptid);
  const image = Buffer.alloc(ENCRYPTED_UNIVERSAL_SLICE_OFFSET + slice.length);
  image.writeUInt32BE(0xcafebabe, 0);
  image.writeUInt32BE(1, 4);
  image.writeUInt32BE(0x0100000c, 8);
  image.writeUInt32BE(0, 12);
  image.writeUInt32BE(ENCRYPTED_UNIVERSAL_SLICE_OFFSET, 16);
  image.writeUInt32BE(slice.length, 20);
  image.writeUInt32BE(14, 24);
  slice.copy(image, ENCRYPTED_UNIVERSAL_SLICE_OFFSET);
  return image;
};
