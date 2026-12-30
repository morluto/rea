import { BinaryReader } from "./binaryContainer.js";
import { truncatedInput } from "./parseFailure.js";
import { err, ok } from "./result.js";

export const isPeReadOnlyData = (characteristics: number): boolean =>
  (characteristics & 0x40000000) !== 0 &&
  (characteristics & 0x80000000) === 0 &&
  (characteristics & 0x20000000) === 0 &&
  (characteristics & 0x40) !== 0;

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
  const virtual_size = reader.u32(8);
  const raw_size = reader.u32(16);
  return ok({
    name: name.toString("latin1", 0, nul < 0 ? name.length : nul),
    virtual_size,
    virtual_address: reader.u32(12),
    raw_size,
    offset: reader.u32(20),
    characteristics: reader.u32(36),
    size: Math.min(peSectionVirtualExtent(virtual_size, raw_size), raw_size),
  });
};
