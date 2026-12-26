export const HERMES_BYTECODE_MAGIC: Readonly<Uint8Array> = Uint8Array.of(
  0xc6,
  0x1f,
  0xbc,
  0x03,
  0xc1,
  0x03,
  0x19,
  0x1f,
);

export const hasHermesBytecodeHeader = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => {
  const length = Math.min(fileSize, HERMES_BYTECODE_MAGIC.length);
  return (
    length > 0 &&
    prefix.length >= length &&
    HERMES_BYTECODE_MAGIC.subarray(0, length).every(
      (byte, index) => prefix[index] === byte,
    )
  );
};
