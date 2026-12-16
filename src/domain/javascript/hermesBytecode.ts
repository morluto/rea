/**
 * The little-endian 64-bit magic (0x1F1903C103BC1FC6) that begins a Hermes
 * bytecode file, the format React Native ships as its compiled JavaScript
 * bundle. REA recognizes the file; it does not decode or disassemble it.
 */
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

/** Whether leading bytes begin a Hermes bytecode file. */
export const hasHermesBytecodeHeader = (prefix: Uint8Array): boolean =>
  prefix.length >= HERMES_BYTECODE_MAGIC.length &&
  HERMES_BYTECODE_MAGIC.every((byte, index) => prefix[index] === byte);
