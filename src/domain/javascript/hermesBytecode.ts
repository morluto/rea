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

export const hasHermesBytecodeHeader = (prefix: Uint8Array): boolean =>
  prefix.length >= HERMES_BYTECODE_MAGIC.length &&
  HERMES_BYTECODE_MAGIC.every((byte, index) => prefix[index] === byte);
