export const elfRecordFormats = [
  { bits: 32, littleEndian: false },
  { bits: 32, littleEndian: true },
  { bits: 64, littleEndian: false },
  { bits: 64, littleEndian: true },
] as const;

/** Prepare a header view with padding on both sides and six unsigned values. */
export const elfHeaderRecordFixture = (length: number, wide: boolean) => {
  const backing = Buffer.alloc(length + 19, 0xa5);
  const bytes = new Uint8Array(backing.buffer, backing.byteOffset + 7, length);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const values = wide
    ? [
        0xffffffffffffffffn,
        0xfedcba9876543210n,
        0x8000000000000001n,
        0x123456789abcdef0n,
        0x8888888888888888n,
        0x7777777777777777n,
      ]
    : [
        0xffffffffn,
        0xfedcba98n,
        0x80000001n,
        0x12345678n,
        0x88888888n,
        0x77777777n,
      ];
  return { backing, bytes, view, values };
};

export const alignTo = (value: number, alignment: number): number =>
  Math.ceil(value / alignment) * alignment;

/** Effective namesz/descsz padding: 8 stays 8; 0, 1, 4, and other values use 4. */
export const notePadding = (declared: number): number =>
  declared === 8 ? 8 : 4;

/** Encode one ELF note, padding name/descriptor to the table alignment. */
export const elfNote = (
  owner: string,
  type: number,
  descriptor: Buffer,
  little = true,
  alignment = 4,
): Buffer => {
  const name = Buffer.from(`${owner}\0`, "latin1");
  const pad = notePadding(alignment);
  const descOff = alignTo(12 + name.length, pad);
  const bytes = Buffer.alloc(alignTo(descOff + descriptor.length, pad));
  const write = (value: number, offset: number) =>
    little
      ? bytes.writeUInt32LE(value, offset)
      : bytes.writeUInt32BE(value, offset);
  write(name.length, 0);
  write(descriptor.length, 4);
  write(type, 8);
  name.copy(bytes, 12);
  descriptor.copy(bytes, descOff);
  return bytes;
};
