import type { BinaryReader } from "./binaryContainer.js";

export const BINARY_GUID_BYTES = 16;

/** Lowercase GUID text. The reader orders the three numeric fields; the final eight bytes stay in source order. */
export const formatBinaryGuid = (
  reader: BinaryReader,
  offset: number,
): string => {
  const guid = reader.range(offset, BINARY_GUID_BYTES, "GUID");
  const data1 = reader.u32(offset).toString(16).padStart(8, "0");
  const data2 = reader
    .u16(offset + 4)
    .toString(16)
    .padStart(4, "0");
  const data3 = reader
    .u16(offset + 6)
    .toString(16)
    .padStart(4, "0");
  const clockSeq = guid.toString("hex", 8, 10);
  const node = guid.toString("hex", 10, BINARY_GUID_BYTES);
  return `${data1}-${data2}-${data3}-${clockSeq}-${node}`;
};
