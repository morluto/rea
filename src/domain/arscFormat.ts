import { BinaryReader } from "./binaryContainer.js";

export const ARSC_HEADER_BYTES = 12;
export const ARSC_CHUNK_TYPE = 0x0002;
export const ARSC_CHUNK_HEADER_BYTES = 8;

export interface ArscHeaderFacts {
  readonly declaredSize: number;
  readonly packageCount: number;
}

export const hasArscHeader = (bytes: Uint8Array): boolean =>
  bytes.length >= ARSC_HEADER_BYTES &&
  bytes[0] === (ARSC_CHUNK_TYPE & 0xff) &&
  bytes[1] === ARSC_CHUNK_TYPE >> 8 &&
  bytes[2] === ARSC_HEADER_BYTES &&
  bytes[3] === 0;

export const readArscHeaderFacts = (
  bytes: Uint8Array,
): ArscHeaderFacts | undefined => {
  if (!hasArscHeader(bytes)) return undefined;
  const reader = new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    true,
    "arsc",
  );
  const declaredSize = reader.u32(4);
  if (declaredSize < ARSC_HEADER_BYTES) return undefined;
  return { declaredSize, packageCount: reader.u32(8) };
};
