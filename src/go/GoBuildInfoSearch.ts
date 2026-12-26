import type { FileMapping } from "../domain/virtualFileMapping.js";
import {
  BinaryFormatFailure,
  safeUnsignedBinaryNumber,
  mappedFileOffset,
  type BinaryContainer,
} from "../domain/binaryContainer.js";
import { firstKeyed, keyedBy, uniqueKeyed } from "../domain/keyedCollection.js";

const buildInfoSectionRange = (
  fileSize: number,
  format: BinaryContainer["format"],
  {
    format: sectionFormat,
    declared_range: { offset, size },
    address,
  }: Extract<BinaryContainer["sections"][number], { format: "elf" | "macho" }>,
): FileMapping => {
  const label =
    sectionFormat === "elf"
      ? "ELF build-info section"
      : "Mach-O build-info section";
  const length = BigInt(fileSize);
  if (offset < 0n || offset > length)
    throw new BinaryFormatFailure(
      "malformed",
      `${label} range is outside the file`,
      {
        format,
        field: label,
        ...(offset >= BigInt(Number.MIN_SAFE_INTEGER) &&
        offset <= BigInt(Number.MAX_SAFE_INTEGER)
          ? { offset: Number(offset) }
          : {}),
      },
    );
  if (size < 0n)
    throw new BinaryFormatFailure("malformed", `${label} size is negative`, {
      format,
      offset: Number(offset),
      field: label,
    });
  if (size > length - offset) {
    const requiredBytes = safeUnsignedBinaryNumber(size);
    throw new BinaryFormatFailure(
      "truncated",
      `${label} range is outside the file`,
      {
        format,
        offset: Number(offset),
        field: label,
        ...(requiredBytes === null
          ? {}
          : {
              extent: {
                availableBytes: fileSize - Number(offset),
                requiredBytes,
              },
            }),
      },
    );
  }
  return { address, offset: Number(offset), size: Number(size) };
};

export interface GoBuildInfoSearchRange extends FileMapping {
  readonly inline_mapping?: FileMapping;
}

const fallbackSearchRanges = (
  container: BinaryContainer,
): readonly GoBuildInfoSearchRange[] => {
  if (container.format === "elf")
    return (container.load_regions ?? [])
      .filter((region) => region.write && !region.execute)
      .map((region) => region.mapping);
  if (container.format === "macho")
    return (container.load_regions ?? [])
      .filter(
        (region) =>
          region.mapping.address !== 0n &&
          region.protection_masks?.current === 3 &&
          region.protection_masks.maximum === 3,
      )
      .slice(0, 1)
      .map((region) => region.mapping);
  if (container.image_base === undefined) return [];
  const section = firstKeyed(
    keyedBy(container.sections, (candidate) =>
      candidate.format === "pe" &&
      candidate.virtual_address !== 0 &&
      candidate.raw_size !== 0 &&
      (candidate.characteristics & ~0x00600000) >>> 0 === 0xc0000040
        ? "writable-initialized-data"
        : undefined,
    ),
    "writable-initialized-data",
    "Go's debug/buildinfo (peExe.DataStart) searches the first writable initialized-data section.",
  );
  return section?.format === "pe"
    ? [
        {
          address: container.image_base + BigInt(section.virtual_address),
          offset: section.offset,
          size: section.size,
        },
      ]
    : [];
};

export const goBuildInfoSearch = (
  fileSize: number,
  container: BinaryContainer,
): readonly GoBuildInfoSearchRange[] => {
  const selected = uniqueKeyed(
    keyedBy(container.sections, (section) =>
      section.format === "elf"
        ? section.name
        : section.format === "macho"
          ? section.section_name
          : undefined,
    ),
    container.format === "elf" ? ".go.buildinfo" : "__go_buildinfo",
  );
  if (!selected.ok)
    throw new BinaryFormatFailure(
      "malformed",
      container.format === "elf"
        ? "ELF contains ambiguous build-info sections"
        : "Mach-O has ambiguous build-info sections",
    );
  const section = selected.value;
  if (section?.format === "elf") {
    if (section.type !== 1)
      throw new BinaryFormatFailure(
        "malformed",
        "ELF build-info section is not file-backed data",
      );
    if (section.compressed)
      throw new BinaryFormatFailure(
        "unsupported",
        "Compressed ELF build-info sections are unsupported",
        { undecodedContent: true },
      );
    const search = buildInfoSectionRange(fileSize, container.format, section);
    if (
      mappedFileOffset(
        container.mappings,
        search.address,
        search.size,
        container.zero_fills,
      ) !== search.offset
    )
      throw new BinaryFormatFailure(
        "malformed",
        "ELF build-info section disagrees with its load mapping",
      );
    return [search];
  }
  if (section?.format === "macho") {
    if (section.segment_unmapped)
      throw new BinaryFormatFailure(
        "malformed",
        "Mach-O build-info section is in an unmapped segment",
      );
    if (section.segment_mapping === null)
      throw new BinaryFormatFailure(
        "malformed",
        "Mach-O build-info section is not file mapped",
      );
    if ([1, 0xc, 0x12].includes(section.type))
      throw new BinaryFormatFailure(
        "malformed",
        "Mach-O build-info section is zero-fill data",
      );
    const search = buildInfoSectionRange(fileSize, container.format, section);
    if (
      mappedFileOffset(
        [section.segment_mapping],
        search.address,
        search.size,
      ) !== search.offset
    )
      throw new BinaryFormatFailure(
        "malformed",
        "Mach-O build-info section disagrees with its segment",
      );
    return [{ ...search, inline_mapping: section.segment_mapping }];
  }
  return fallbackSearchRanges(container);
};
