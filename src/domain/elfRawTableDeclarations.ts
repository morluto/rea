import { BinaryReader, bufferView } from "./binaryContainer.js";
import { elfFixedHeaderWidth } from "./elfFixedHeader.js";
import { truncatedElfRecord } from "./elfRecord.js";
import { ok } from "./result.js";

export const readElfRawTableDeclarations = (
  bytes: Uint8Array,
  format: { readonly elfClass: 32 | 64; readonly byteOrder: "little" | "big" },
) => {
  const { elfClass, byteOrder } = format;
  const wide = elfClass === 64;
  const requiredBytes = elfFixedHeaderWidth(elfClass);
  if (bytes.byteLength < requiredBytes)
    return truncatedElfRecord("ELF table declarations are truncated", {
      availableBytes: bytes.byteLength,
      requiredBytes,
    });
  const reader = new BinaryReader(
    bufferView(bytes),
    byteOrder === "little",
    "elf",
  );
  return ok({
    programs: {
      offset: reader.word(wide ? 32 : 28, elfClass),
      width: reader.u16(wide ? 54 : 42),
      count: reader.u16(wide ? 56 : 44),
    },
    sections: {
      offset: reader.word(wide ? 40 : 32, elfClass),
      width: reader.u16(wide ? 58 : 46),
      count: reader.u16(wide ? 60 : 48),
      namesIndex: reader.u16(wide ? 62 : 50),
    },
  });
};
