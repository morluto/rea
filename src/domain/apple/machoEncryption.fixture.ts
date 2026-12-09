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

/** A FAT file whose plaintext arm64 slice is at 0x4000 and encrypted x86_64 slice at 0xc000. */
export const plaintextBesideEncryptedSlice = (): Buffer => {
  const arm64 = encryptedMacho(0);
  const x86 = encryptedMacho(1);
  x86.writeUInt32LE(0x01000007, 4);
  x86.writeUInt32LE(3, 8);
  const image = Buffer.alloc(0xc000 + x86.length);
  image.writeUInt32BE(0xcafebabe, 0);
  image.writeUInt32BE(2, 4);
  for (const [index, [cpu, subtype, offset, slice]] of [
    [0x0100000c, 0, 0x4000, arm64],
    [0x01000007, 3, 0xc000, x86],
  ].entries() as IterableIterator<[number, [number, number, number, Buffer]]>) {
    const entry = 8 + index * 20;
    image.writeUInt32BE(cpu, entry);
    image.writeUInt32BE(subtype, entry + 4);
    image.writeUInt32BE(offset, entry + 8);
    image.writeUInt32BE(slice.length, entry + 12);
    image.writeUInt32BE(14, entry + 16);
    slice.copy(image, offset);
  }
  return image;
};
