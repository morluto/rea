/**
 * Hermes bytecode bytes specified independently of REA's recognizer: Hermes
 * declares its file magic as the 64-bit integer 0x1F1903C103BC1FC6 and writes
 * it little-endian. A version word and bytes that are not valid UTF-8 follow.
 */
export const hermesBytecodeFixture = (): Buffer => {
  const header = Buffer.alloc(12);
  header.writeBigUInt64LE(0x1f1903c103bc1fc6n, 0);
  header.writeUInt32LE(0x60, 8);
  return Buffer.concat([header, Buffer.from([0xff, 0xfe, 0x80, 0x81, 0x00])]);
};
