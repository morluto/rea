import { BinaryReader } from "./binaryContainer.js";
import { truncatedInput } from "./parseFailure.js";
import { err, ok } from "./result.js";

export const PE_SECTION_HEADER_BYTES = 40;

export const peSectionVirtualExtent = (
  virtualSize: number,
  rawSize: number,
): number => (virtualSize === 0 ? rawSize : virtualSize);

export const peSectionTableExtent = (
  optionalHeaderOffset: number,
  optionalHeaderSize: number,
  sectionCount: number,
) => ({
  sectionTableOffset: optionalHeaderOffset + optionalHeaderSize,
  sectionTableBytes: sectionCount * PE_SECTION_HEADER_BYTES,
});

export const observePeHeaderExtent = ({
  optionalHeaderOffset,
  optionalHeaderSize,
  sectionCount,
  sizeOfHeaders,
  fileSize,
}: {
  readonly optionalHeaderOffset: number;
  readonly optionalHeaderSize: number;
  readonly sectionCount: number;
  readonly sizeOfHeaders: number;
  readonly fileSize: number;
}) => {
  const { sectionTableOffset, sectionTableBytes } = peSectionTableExtent(
    optionalHeaderOffset,
    optionalHeaderSize,
    sectionCount,
  );
  const sizeOfHeadersState =
    sizeOfHeaders < sectionTableOffset + sectionTableBytes
      ? "before-section-table-end"
      : sizeOfHeaders > fileSize
        ? "past-file-end"
        : "valid";
  return { sectionTableOffset, sectionTableBytes, sizeOfHeadersState };
};

export const readPeSectionHeader = (bytes: Buffer) => {
  if (bytes.length < PE_SECTION_HEADER_BYTES)
    return err(
      truncatedInput(
        "pe",
        `PE section header is truncated: ${String(bytes.length)} bytes available, ${String(PE_SECTION_HEADER_BYTES)} required`,
        {
          field: "section header",
          extent: {
            availableBytes: bytes.length,
            requiredBytes: PE_SECTION_HEADER_BYTES,
          },
        },
      ),
    );
  const reader = new BinaryReader(bytes, true, "pe");
  const name = bytes.subarray(0, 8);
  const nul = name.indexOf(0);
  const {
    virtualSize,
    virtualAddress,
    rawDataSize,
    rawDataOffset,
    characteristics,
  } = readCoffSectionHeaderFields(reader, 0);
  return ok({
    name: name.toString("latin1", 0, nul < 0 ? name.length : nul),
    virtual_size: virtualSize,
    virtual_address: virtualAddress,
    raw_size: rawDataSize,
    offset: rawDataOffset,
    characteristics,
    size: Math.min(
      peSectionVirtualExtent(virtualSize, rawDataSize),
      rawDataSize,
    ),
  });
};

export const readCoffSectionHeaderFields = (
  reader: BinaryReader,
  base: number,
) => ({
  virtualSize: reader.u32(base + 8),
  virtualAddress: reader.u32(base + 12),
  rawDataSize: reader.u32(base + 16),
  rawDataOffset: reader.u32(base + 20),
  relocationOffset: reader.u32(base + 24),
  lineNumberOffset: reader.u32(base + 28),
  relocationCount: reader.u16(base + 32),
  lineNumberCount: reader.u16(base + 34),
  characteristics: reader.u32(base + 36),
});
