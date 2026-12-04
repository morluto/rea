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
