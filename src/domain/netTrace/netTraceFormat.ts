export const NETTRACE_IDENTITY_BYTES = 12;

const MAGIC = Uint8Array.of(0x4e, 0x65, 0x74, 0x74, 0x72, 0x61, 0x63, 0x65);
const FAST_SERIALIZATION_NAME_BYTES = 20;
const VERSIONED_HEADER_RESERVED = 0;

export const hasNetTraceHeader = (bytes: Uint8Array): boolean =>
  bytes.length >= NETTRACE_IDENTITY_BYTES &&
  MAGIC.every((byte, index) => bytes[index] === byte) &&
  (bytes[8] === FAST_SERIALIZATION_NAME_BYTES ||
    bytes[8] === VERSIONED_HEADER_RESERVED) &&
  bytes[9] === 0 &&
  bytes[10] === 0 &&
  bytes[11] === 0;
