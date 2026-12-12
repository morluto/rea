/** Recognition names the stream; the archive reader validates its structure. */
export const hasEvtxHeader = (bytes: Uint8Array): boolean =>
  bytes.length >= 8 &&
  bytes[0] === 0x45 &&
  bytes[1] === 0x6c &&
  bytes[2] === 0x66 &&
  bytes[3] === 0x46 &&
  bytes[4] === 0x69 &&
  bytes[5] === 0x6c &&
  bytes[6] === 0x65 &&
  bytes[7] === 0;
