import { BinaryReader } from "../binaryContainer.js";
import { err, ok, type Result } from "../result.js";

export interface MachoSectionHeader {
  readonly nameBytes: Buffer;
  readonly segmentNameBytes: Buffer;
  readonly address: bigint;
  readonly size: bigint;
  readonly offset: number;
  readonly alignmentExponent: number;
  readonly relocationOffset: number;
  readonly relocationCount: number;
  readonly flags: number;
  readonly reserved1: number;
  readonly reserved2: number;
  readonly reserved3?: number;
}

export const machoSectionHeaderSize = (wide: boolean): 68 | 80 =>
  wide ? 80 : 68;

export type MachoSectionHeaderError =
  | { readonly kind: "malformed"; readonly message: string }
  | { readonly kind: "truncated"; readonly message: string };

export const readMachoSectionHeader = (
  bytes: Uint8Array,
  wide: boolean,
  littleEndian: boolean,
): Result<MachoSectionHeader, MachoSectionHeaderError> => {
  const requiredBytes = machoSectionHeaderSize(wide);
  if (bytes.byteLength < requiredBytes)
    return err({
      kind: "truncated",
      message: `Mach-O section header is truncated: ${String(bytes.byteLength)} bytes available, ${String(requiredBytes)} required`,
    });
  const reader = BinaryReader.fromView(bytes, littleEndian, "macho");
  const bits = wide ? 64 : 32;
  return ok({
    nameBytes: Buffer.from(reader.range(0, 16, "Mach-O section name")),
    segmentNameBytes: Buffer.from(
      reader.range(16, 16, "Mach-O section segment name"),
    ),
    address: reader.word(32, bits),
    size: reader.word(wide ? 40 : 36, bits),
    offset: reader.u32(wide ? 48 : 40),
    alignmentExponent: reader.u32(wide ? 52 : 44),
    relocationOffset: reader.u32(wide ? 56 : 48),
    relocationCount: reader.u32(wide ? 60 : 52),
    flags: reader.u32(wide ? 64 : 56),
    reserved1: reader.u32(wide ? 68 : 60),
    reserved2: reader.u32(wide ? 72 : 64),
    ...(wide ? { reserved3: reader.u32(76) } : {}),
  });
};

export const isMachoZeroFillSection = (flags: number): boolean =>
  [1, 0xc, 0x12].includes(flags & 0xff);

type SectionExtent = Pick<
  MachoSectionHeader,
  "address" | "size" | "offset" | "flags"
>;

interface SegmentExtent {
  readonly address: bigint;
  readonly memorySize: bigint;
  readonly fileOffset: bigint;
  readonly fileSize: bigint;
}

const extentContains = (size: bigint, extentSize: bigint, delta: bigint) =>
  delta >= 0n && delta <= extentSize && size <= extentSize - delta;

export const machoSectionBacking = (
  section: SectionExtent,
  segment: SegmentExtent,
) => {
  const { size } = section;
  const zeroFill = isMachoZeroFillSection(section.flags);
  const inSegmentFile = extentContains(
    size,
    segment.fileSize,
    BigInt(section.offset) - segment.fileOffset,
  );
  const inSegmentMemory = extentContains(
    size,
    segment.memorySize,
    section.address - segment.address,
  );
  return {
    onDisk: !zeroFill && inSegmentFile,
    issue: zeroFill
      ? "is zero-fill"
      : !inSegmentMemory
        ? "exceeds its segment's virtual extent"
        : !inSegmentFile
          ? "exceeds its segment's file extent"
          : null,
  } as const;
};

export const admitMachoSectionPayload = (
  section: Pick<MachoSectionHeader, "size" | "offset" | "flags">,
  imageBytes: number,
): Result<null, { readonly kind: "malformed"; readonly message: string }> =>
  section.size === 0n ||
  isMachoZeroFillSection(section.flags) ||
  (section.offset <= imageBytes &&
    section.size <= BigInt(imageBytes - section.offset))
    ? ok(null)
    : err({
        kind: "malformed",
        message: "Mach-O section payload is outside the file",
      });
