import { BinaryReader } from "./binaryContainer.js";

export const AXML_HEADER_BYTES = 8;
export const AXML_CHUNK_TYPE = 0x0003;
export const AXML_CHUNK_HEADER_BYTES = 8;

export interface AxmlHeaderFacts {
  readonly declaredSize: number;
}

export const hasAxmlHeader = (bytes: Uint8Array): boolean =>
  bytes.length >= AXML_HEADER_BYTES &&
  bytes[0] === (AXML_CHUNK_TYPE & 0xff) &&
  bytes[1] === AXML_CHUNK_TYPE >> 8 &&
  bytes[2] === AXML_HEADER_BYTES &&
  bytes[3] === 0;

export const readAxmlHeaderFacts = (
  bytes: Uint8Array,
): AxmlHeaderFacts | undefined => {
  if (!hasAxmlHeader(bytes)) return undefined;
  const reader = new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    true,
    "axml",
  );
  const declaredSize = reader.u32(4);
  if (declaredSize < AXML_HEADER_BYTES) return undefined;
  return { declaredSize };
};
