import { BinaryReader, bufferView } from "./binaryContainer.js";
import { err, ok } from "./result.js";

export type ElfSectionHeader = Extract<
  ReturnType<typeof readElfSectionHeader>,
  { readonly ok: true }
>["value"];
export const isElfReadOnlyData = (section: {
  readonly type: number;
  readonly flags: bigint;
}): boolean => section.type === 1 && (section.flags & 7n) === 2n;

export const elfSectionHeaderWidth = (bits: 32 | 64): 40 | 64 =>
  bits === 64 ? 64 : 40;

export const readElfSectionHeader = (
  bytes: Uint8Array,
  bits: 32 | 64,
  littleEndian: boolean,
) => {
  const wide = bits === 64;
  const requiredBytes = elfSectionHeaderWidth(bits);
  if (bytes.byteLength < requiredBytes)
    return err({
      kind: "truncated" as const,
      message: "ELF section header is truncated",
      extent: { availableBytes: bytes.byteLength, requiredBytes },
    });
  const reader = new BinaryReader(bufferView(bytes), littleEndian, "elf");
  const flags = reader.word(8, bits);
  return ok({
    nameOffset: reader.u32(0),
    type: reader.u32(4),
    flags,
    compressed: (flags & 0x800n) !== 0n,
    address: reader.word(wide ? 16 : 12, bits),
    offset: reader.word(wide ? 24 : 16, bits),
    size: reader.word(wide ? 32 : 20, bits),
    link: reader.u32(wide ? 40 : 24),
    info: reader.u32(wide ? 44 : 28),
    alignment: reader.word(wide ? 48 : 32, bits),
    entrySize: reader.word(wide ? 56 : 36, bits),
  });
};
