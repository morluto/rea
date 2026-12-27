import { CoverageAccumulator } from "../coverageAccumulator.js";
import type {
  Esp8266ImageMetadata,
  EspImageMetadata,
  EspImageSegmentMetadata,
  EspImageSignatureBlockMetadata,
} from "../formatMetadata/firmwareMetadata.js";
import {
  ESP_CHIP_TABLE_SOURCE,
  espSegmentPlacement,
  espChipForId,
  espDeclaredPageBytes,
  espDeclaredPageNote,
  espPageSizedMappingAmbiguity,
  espSegmentLengthLimit,
  type EspChip,
} from "./espChips.js";
import {
  ESP_FLASH_SECTOR_BYTES,
  ESP_IMAGE_DIGEST_BYTES,
  ESP_IMAGE_SEGMENT_HEADER_BYTES,
  ESP_SIGNATURE_BLOCK_BYTES,
  decodeEspDescriptor,
  decodeEspSignatureBlock,
  espImageHeaderChipId,
  espSignatureSlot,
  firstUnerased,
  hex,
  offsetText,
  u16,
  u32,
  type EspSignedContentDigests,
} from "./espImageStructures.js";
import { byteToHex } from "../../kernel/byteToHex.js";

const ESP32_RESERVED_HEADER_OFFSET = 19;
const ESP32_RESERVED_HEADER_BYTES = 4;
const SIGNATURE_SLOTS = 3;

export interface EspImageSegment {
  readonly dataOffset: number;
  readonly availableLength: number;
  readonly metadata: EspImageSegmentMetadata;
}

export interface EspImageSignatureBlock {
  readonly offset: number;
  readonly metadata: EspImageSignatureBlockMetadata;
}

export interface EspImage<
  Metadata extends EspImageMetadata | Esp8266ImageMetadata = EspImageMetadata,
> {
  readonly metadata: Metadata;
  readonly segments: readonly EspImageSegment[];
  readonly signatureBlocks: readonly EspImageSignatureBlock[];
  readonly coverage: "complete" | "unknown";
  readonly limitations: readonly string[];
}

export interface ObservedSegmentHeader {
  readonly index: number;
  readonly headerOffset: number;
  readonly loadAddress: number;
  readonly length: number;
}

export interface EspImageObservations {
  readonly fileSize: number;
  readonly observedEnd: number;
  readonly header: Uint8Array;
  readonly segments: readonly ObservedSegmentHeader[];
  readonly descriptorBytes: Uint8Array;
  readonly checksum: number;
  readonly firstNonzeroPadding: number | undefined;
  readonly checksumOffset: number | undefined;
  readonly storedChecksum: number | undefined;
  readonly imageSha256: string | undefined;
  readonly storedDigest: Uint8Array;
  readonly imageEnd: number | undefined;
  readonly sectorOffset: number | undefined;
  readonly gapFirstUnerased: number | undefined;
  readonly sector: Uint8Array;
  readonly restFirstUnerased: number | undefined;
  readonly signedContent: EspSignedContentDigests;
}

type ByteRange = EspImageMetadata["undescribed_trailing"][number];

const hexByte = (value: number): string => `0x${byteToHex(value)}`;

export const ESP_IMAGE_LIMITATIONS = {
  addressOverlap: (first: number, second: number, start: number): string =>
    `ESP image segments ${String(first)} and ${String(second)} declare overlapping addresses starting at ${offsetText(start)}. Check both file ranges before attributing bytes to that address.`,
  inventoryScope:
    "ESP image inventory reads the header-declared segments, checksum, appended SHA-256, descriptor and Secure Boot v2 signature blocks. Segment classification follows ESP-IDF v6.1 should_map and should_load for a cold boot and does not check RAM ranges; signatures are not cryptographically verified, and code is not disassembled.",
  undescribedTrailing: (
    bytes: number,
    ranges: number,
    firstOffset: number,
  ): string =>
    `${String(bytes)} bytes after the ESP image, in ${String(ranges)} range(s) from offset ${offsetText(firstOffset)}, are not described by its header, erased flash or a signature sector. They may be other flash contents, a Secure Boot v1 signature, or flash segments that esptool --ram-only-header leaves out of the segment count.`,
  unknownChip: (chipId: number): string =>
    `ESP image chip_id 0x${chipId.toString(16).padStart(4, "0")} is not in the ${ESP_CHIP_TABLE_SOURCE} chip table; chip, ISA and segment classification are unknown.`,
  unclassifiedPages: (target: string, low: number, high: number): string =>
    `${target} maps flash through 256 MMU pages, and this image declares no page size that covers every segment; segments from ${offsetText(low)} to ${offsetText(high)} are unclassified.`,
  declaredPages: (target: string, pageBytes: number, low: number): string =>
    `${target} flash placement from ${offsetText(low)} ${espDeclaredPageNote(pageBytes)}`,
  segmentLengthUnaligned: (index: number, length: number): string =>
    `ESP image segment ${String(index)} length ${offsetText(length)} is not a multiple of 4; ESP-IDF rejects such an image.`,
  segmentLengthTooLarge: (
    index: number,
    length: number,
    limit: number,
    target: string,
  ): string =>
    `ESP image segment ${String(index)} length ${offsetText(length)} is ${String(limit / 0x10_0000)} MiB or more; ESP-IDF rejects such an image for ${target}.`,
  truncatedSegment: (
    index: number,
    declared: number,
    offset: number,
    available: number,
  ): string =>
    `ESP image is truncated: segment ${String(index)} declares ${String(declared)} bytes at offset ${offsetText(offset)}, but the file holds ${String(available)}.`,
  truncatedSegmentHeaders: (declared: number, present: number): string =>
    `ESP image is truncated: the header declares ${String(declared)} segments, but the file ends before the header of segment ${String(present)}.`,
  truncatedBeforeChecksum: (offset: number): string =>
    `ESP image is truncated before its checksum at offset ${offsetText(offset)}.`,
  checksumMismatch: (
    stored: number,
    offset: number,
    computed: number,
  ): string =>
    `ESP image checksum ${hexByte(stored)} at offset ${offsetText(offset)} does not match the computed ${hexByte(computed)}.`,
  truncatedBeforeDigest: (offset: number): string =>
    `ESP image is truncated before its appended SHA-256 at offset ${offsetText(offset)}.`,
  digestMismatch: (offset: number): string =>
    `ESP image appended SHA-256 at offset ${offsetText(offset)} does not match the SHA-256 of the bytes before it.`,
  segmentEntryTruncated: (
    index: number,
    declared: number,
    available: number,
  ): string =>
    `ESP image segment ${String(index)} is truncated: its header declares ${String(declared)} bytes; the file holds ${String(available)}.`,
  signatureDigestMismatch: (slot: number, offset: number): string =>
    `Secure Boot v2 signature block in slot ${String(slot)} at offset ${offsetText(offset)} records an image digest that does not match the bytes before its sector.`,
  invalidSignatureSlot: (slot: number, offset: number): string =>
    `Secure Boot v2 slot ${String(slot)} at offset ${offsetText(offset)} has the 0xE7 magic but not a matching CRC32 or a complete block; it is not a valid signature block.`,
  signatureSlotsCut: (fileSize: number, sector: number): string =>
    `The file ends at ${offsetText(fileSize)} in erased flash, before the Secure Boot v2 signature slots at ${offsetText(sector)} are complete; signature blocks may be missing.`,
  signatureSectorTruncated: (
    sector: number,
    fileSize: number,
    sectorEnd: number,
  ): string =>
    `Secure Boot v2 signature sector at offset ${offsetText(sector)} is truncated: the file ends at ${offsetText(fileSize)}, before ${offsetText(sectorEnd)}.`,
  esp8266InventoryScope:
    "ESP8266 image inventory reads the 8-byte header, the header-declared segments and the checksum, as esptool v5.6.0 reads an ESP8266 image with magic 0xE9. The caller named the chip; the header does not record it. Segments are not classified: ESP-IDF's should_map and should_load describe ESP32-family bootloaders, and REA models neither the ESP8266 ROM bootloader nor a second-stage loader. Code is not disassembled.",
  esp8266SegmentLengthUnaligned: (index: number, length: number): string =>
    `ESP8266 image segment ${String(index)} length ${offsetText(length)} is not a multiple of 4; esptool does not write such a segment.`,
  esp8266SuspiciousSegment: (
    index: number,
    address: number,
    length: number,
  ): string =>
    `esptool v5.6.0 warns that ESP8266 image segment ${String(index)} is suspicious: it loads ${String(length)} bytes at ${offsetText(address)}, and esptool expects at most 65536 bytes at an address from 0x3ffe0000 through 0x40200000. A file that is not an ESP8266 image also gives such segments.`,
  esp8266UndescribedTrailing: (bytes: number, firstOffset: number): string =>
    `${String(bytes)} bytes after the ESP8266 image, from offset ${offsetText(firstOffset)}, are not described by its header or erased flash. They may be other flash contents, or the SHA-256 that esptool appends to a version 3 image.`,
} as const;

const imageCoverage = (
  observed: EspImageObservations,
  limitations: string[],
): CoverageAccumulator => {
  const coverage = new CoverageAccumulator().recordComplete();
  if (observed.firstNonzeroPadding !== undefined) {
    const detail = `The first nonzero byte in the padding before the ESP image checksum is at file offset ${offsetText(observed.firstNonzeroPadding)}.`;
    limitations.push(detail);
    coverage.recordUnknown(detail);
  }
  return coverage;
};

export const deriveEspImage = (observed: EspImageObservations): EspImage => {
  const limitations: string[] = [];
  const chipId = espImageHeaderChipId(observed.header);
  const chip = espChipForId(chipId);
  const first = observed.segments[0];
  const descriptor =
    first === undefined
      ? null
      : decodeEspDescriptor(
          observed.descriptorBytes,
          first.headerOffset + ESP_IMAGE_SEGMENT_HEADER_BYTES,
          limitations,
        );
  const pageBytes = espDeclaredPageBytes(chip, descriptor);
  const segments = observed.segments.map((segment) =>
    segmentFacts(observed, segment, chip, pageBytes),
  );
  limitations.push(...segmentLimitations(chipId, chip, segments, pageBytes));
  reportAddressOverlap(segments, limitations);
  const truncated = truncation(observed, segments, limitations);
  const checksum = checksumFacts(observed, truncated, limitations);
  const appendedSha256 = digestFacts(observed, limitations);
  const trailing = trailingFacts(observed, limitations);
  const undescribedBytes = trailing.undescribed.reduce(
    (total, { length }) => total + length,
    0,
  );
  const firstUndescribed = trailing.undescribed[0];
  if (firstUndescribed !== undefined)
    limitations.push(
      ESP_IMAGE_LIMITATIONS.undescribedTrailing(
        undescribedBytes,
        trailing.undescribed.length,
        firstUndescribed.offset,
      ),
    );
  const coverageAccumulator = imageCoverage(observed, limitations);
  const reserved = observed.header.subarray(
    ESP32_RESERVED_HEADER_OFFSET,
    ESP32_RESERVED_HEADER_OFFSET + ESP32_RESERVED_HEADER_BYTES,
  );
  const firstNonzeroReserved = reserved.findIndex((byte) => byte !== 0);
  if (firstNonzeroReserved >= 0) {
    const offset = ESP32_RESERVED_HEADER_OFFSET + firstNonzeroReserved;
    const detail = `The first nonzero reserved byte in the ESP image header is at file offset ${offsetText(offset)}.`;
    limitations.push(detail);
    coverageAccumulator.recordUnknown(detail);
  }
  if (truncated) coverageAccumulator.recordUnknown("ESP image is truncated");
  if (!imageComplete(observed))
    coverageAccumulator.recordUnknown("ESP image metadata is incomplete");
  if (trailing.undescribed.length > 0)
    coverageAccumulator.recordUnknown(
      "ESP image has undescribed trailing bytes",
    );
  if (trailing.truncated)
    coverageAccumulator.recordUnknown(
      "ESP image trailing signature blocks are truncated",
    );
  return {
    metadata: {
      kind: "esp-image",
      header: headerFacts(observed.header, reserved),
      chip:
        chip === undefined
          ? null
          : {
              target: chip.target,
              isa: chip.isa,
              source: ESP_CHIP_TABLE_SOURCE,
            },
      checksum,
      appended_sha256: appendedSha256,
      image_end: observed.imageEnd ?? null,
      signature_sector_offset:
        trailing.blocks.length > 0 ? (observed.sectorOffset ?? null) : null,
      undescribed_trailing: trailing.undescribed,
      descriptor,
      flash_dump: null,
    },
    segments,
    signatureBlocks: trailing.blocks,
    coverage: coverageAccumulator.finalizeCompleteOrUnknown(),
    limitations,
  };
};

const ESP8266_USUAL_LOW = 0x3ffe_0000;
const ESP8266_USUAL_HIGH = 0x4020_0000;
const ESP8266_USUAL_LENGTH = 0x1_0000;

export const deriveEsp8266Image = (
  observed: EspImageObservations,
): EspImage<Esp8266ImageMetadata> => {
  const limitations: string[] = [];
  const segments = observed.segments.map((segment) =>
    segmentFacts(observed, segment, undefined),
  );
  reportAddressOverlap(segments, limitations);
  for (const { metadata } of segments) {
    if (metadata.data_len % 4 !== 0)
      limitations.push(
        ESP_IMAGE_LIMITATIONS.esp8266SegmentLengthUnaligned(
          metadata.index,
          metadata.data_len,
        ),
      );
    if (
      metadata.load_addr > ESP8266_USUAL_HIGH ||
      metadata.load_addr < ESP8266_USUAL_LOW ||
      metadata.data_len > ESP8266_USUAL_LENGTH
    )
      limitations.push(
        ESP_IMAGE_LIMITATIONS.esp8266SuspiciousSegment(
          metadata.index,
          metadata.load_addr,
          metadata.data_len,
        ),
      );
  }
  const truncated = truncation(observed, segments, limitations);
  const checksum = checksumFacts(observed, truncated, limitations);
  const first = observed.restFirstUnerased;
  const undescribed =
    observed.imageEnd === undefined || first === undefined
      ? []
      : [{ offset: first, length: observed.fileSize - first }];
  if (first !== undefined && undescribed.length > 0)
    limitations.push(
      ESP_IMAGE_LIMITATIONS.esp8266UndescribedTrailing(
        observed.fileSize - first,
        first,
      ),
    );
  const coverageAccumulator = imageCoverage(observed, limitations);
  if (truncated)
    coverageAccumulator.recordUnknown("ESP8266 image is truncated");
  if (!imageComplete(observed))
    coverageAccumulator.recordUnknown("ESP8266 image metadata is incomplete");
  if (undescribed.length > 0)
    coverageAccumulator.recordUnknown(
      "ESP8266 image has undescribed trailing bytes",
    );
  return {
    metadata: {
      kind: "esp8266-image",
      header: commonHeaderFacts(observed.header),
      checksum,
      image_end: observed.imageEnd ?? null,
      undescribed_trailing: undescribed,
    },
    segments,
    signatureBlocks: [],
    coverage: coverageAccumulator.finalizeCompleteOrUnknown(),
    limitations,
  };
};

const imageComplete = (observed: EspImageObservations): boolean =>
  observed.imageEnd !== undefined;

const commonHeaderFacts = (
  header: Uint8Array,
): Esp8266ImageMetadata["header"] => ({
  segment_count: header[1] ?? 0,
  spi_mode: header[2] ?? 0,
  spi_speed: (header[3] ?? 0) & 0x0f,
  spi_size: (header[3] ?? 0) >> 4,
  entry_addr: u32(header, 4),
});

const headerFacts = (
  header: Uint8Array,
  reserved: Uint8Array,
): EspImageMetadata["header"] => ({
  ...commonHeaderFacts(header),
  wp_pin: header[8] ?? 0,
  spi_pin_drv: hex(header.subarray(9, 12)),
  chip_id: espImageHeaderChipId(header),
  min_chip_rev: header[14] ?? 0,
  min_chip_rev_full: u16(header, 15),
  max_chip_rev_full: u16(header, 17),
  reserved: hex(reserved),
  hash_appended: header[23] === 1,
});

const segmentFacts = (
  observed: EspImageObservations,
  segment: ObservedSegmentHeader,
  chip: EspChip | undefined,
  pageBytes?: number,
): EspImageSegment => {
  const dataOffset = segment.headerOffset + ESP_IMAGE_SEGMENT_HEADER_BYTES;
  return {
    dataOffset,
    availableLength: Math.max(
      0,
      Math.min(segment.length, observed.observedEnd - dataOffset),
    ),
    metadata: {
      kind: "esp-image-segment",
      index: segment.index,
      load_addr: segment.loadAddress,
      data_len: segment.length,
      header_offset: segment.headerOffset,
      classification: espSegmentPlacement(chip, segment.loadAddress, pageBytes)
        .classification,
    },
  };
};

const reportAddressOverlap = (
  segments: readonly EspImageSegment[],
  limitations: string[],
): void => {
  for (const { metadata: a } of segments) {
    if (a.classification === "not-loaded") continue;
    for (const { metadata: b } of segments) {
      if (b.index <= a.index || b.classification === "not-loaded") continue;
      const start = Math.max(a.load_addr, b.load_addr);
      const end = Math.min(a.load_addr + a.data_len, b.load_addr + b.data_len);
      if (start < end) {
        limitations.push(
          ESP_IMAGE_LIMITATIONS.addressOverlap(a.index, b.index, start),
        );
        return;
      }
    }
  }
};

const segmentLimitations = (
  chipId: number,
  chip: EspChip | undefined,
  segments: readonly EspImageSegment[],
  pageBytes: number | undefined,
): string[] => {
  const limitations: string[] = [];
  if (chip === undefined)
    limitations.push(ESP_IMAGE_LIMITATIONS.unknownChip(chipId));
  else if (chip.pageSizedMapping !== undefined) {
    const { low, high } = espPageSizedMappingAmbiguity(chip.pageSizedMapping);
    if (
      pageBytes !== undefined &&
      segments.some(
        ({ metadata }) =>
          metadata.classification === "mapped" &&
          metadata.load_addr + metadata.data_len > low,
      )
    )
      limitations.push(
        ESP_IMAGE_LIMITATIONS.declaredPages(chip.target, pageBytes, low),
      );
    if (segments.some(({ metadata }) => metadata.classification === "unknown"))
      limitations.push(
        ESP_IMAGE_LIMITATIONS.unclassifiedPages(chip.target, low, high),
      );
  }
  const lengthLimit =
    chip === undefined ? undefined : espSegmentLengthLimit(chip);
  for (const { metadata } of segments) {
    if (metadata.data_len % 4 !== 0)
      limitations.push(
        ESP_IMAGE_LIMITATIONS.segmentLengthUnaligned(
          metadata.index,
          metadata.data_len,
        ),
      );
    if (
      chip !== undefined &&
      lengthLimit !== undefined &&
      metadata.data_len >= lengthLimit
    )
      limitations.push(
        ESP_IMAGE_LIMITATIONS.segmentLengthTooLarge(
          metadata.index,
          metadata.data_len,
          lengthLimit,
          chip.target,
        ),
      );
  }
  return limitations;
};

const truncation = (
  observed: EspImageObservations,
  segments: readonly EspImageSegment[],
  limitations: string[],
): boolean => {
  const declared = observed.header[1] ?? 0;
  const short = segments.find(
    ({ availableLength, metadata }) => availableLength < metadata.data_len,
  );
  if (short !== undefined) {
    limitations.push(
      ESP_IMAGE_LIMITATIONS.truncatedSegment(
        short.metadata.index,
        short.metadata.data_len,
        short.dataOffset,
        short.availableLength,
      ),
    );
    return true;
  }
  if (segments.length < declared) {
    limitations.push(
      ESP_IMAGE_LIMITATIONS.truncatedSegmentHeaders(declared, segments.length),
    );
    return true;
  }
  return false;
};

const checksumFacts = (
  observed: EspImageObservations,
  truncated: boolean,
  limitations: string[],
): EspImageMetadata["checksum"] => {
  const offset = observed.checksumOffset ?? null;
  const computed = truncated ? null : observed.checksum;
  const stored = observed.storedChecksum ?? null;
  if (offset === null || computed === null || stored === null) {
    if (!truncated && offset !== null)
      limitations.push(ESP_IMAGE_LIMITATIONS.truncatedBeforeChecksum(offset));
    return { offset, stored, computed, status: "unavailable" };
  }
  if (stored !== computed)
    limitations.push(
      ESP_IMAGE_LIMITATIONS.checksumMismatch(stored, offset, computed),
    );
  return {
    offset,
    stored,
    computed,
    status: stored === computed ? "valid" : "invalid",
  };
};

const digestFacts = (
  observed: EspImageObservations,
  limitations: string[],
): EspImageMetadata["appended_sha256"] => {
  if (observed.header[23] !== 1)
    return {
      offset: null,
      stored: null,
      computed: null,
      status: "not-appended",
    };
  const offset =
    observed.checksumOffset === undefined ? null : observed.checksumOffset + 1;
  const computed = observed.imageSha256 ?? null;
  if (
    offset === null ||
    computed === null ||
    observed.observedEnd < offset + ESP_IMAGE_DIGEST_BYTES
  ) {
    if (computed !== null && offset !== null)
      limitations.push(ESP_IMAGE_LIMITATIONS.truncatedBeforeDigest(offset));
    return { offset, stored: null, computed, status: "unavailable" };
  }
  const stored = hex(observed.storedDigest);
  if (stored !== computed)
    limitations.push(ESP_IMAGE_LIMITATIONS.digestMismatch(offset));
  return {
    offset,
    stored,
    computed,
    status: stored === computed ? "valid" : "invalid",
  };
};

const trailingFacts = (
  observed: EspImageObservations,
  limitations: string[],
): {
  readonly blocks: EspImageSignatureBlock[];
  readonly undescribed: ByteRange[];
  readonly truncated: boolean;
} => {
  const { imageEnd: end, sectorOffset: sector, fileSize } = observed;
  const blocks: EspImageSignatureBlock[] = [];
  const undescribed: ByteRange[] = [];
  if (end === undefined || sector === undefined || fileSize <= end)
    return { blocks, undescribed, truncated: false };
  const add = (from: number | undefined, to: number): void => {
    if (from === undefined || to <= from) return;
    const last = undescribed.at(-1);
    if (last !== undefined && last.offset + last.length === from)
      undescribed[undescribed.length - 1] = {
        offset: last.offset,
        length: to - last.offset,
      };
    else undescribed.push({ offset: from, length: to - from });
  };
  add(observed.gapFirstUnerased, Math.min(sector, fileSize));
  const held = observed.sector.subarray(
    0,
    Math.max(0, Math.min(ESP_FLASH_SECTOR_BYTES, fileSize - sector)),
  );
  const slots = Array.from({ length: SIGNATURE_SLOTS }, (_, index) => {
    const from = index * ESP_SIGNATURE_BLOCK_BYTES;
    const bytes = held.subarray(from, from + ESP_SIGNATURE_BLOCK_BYTES);
    return {
      index,
      offset: sector + from,
      bytes,
      kind: bytes.length === 0 ? undefined : espSignatureSlot(bytes),
    };
  });
  for (const { index, offset, bytes, kind } of slots) {
    if (kind === "block") {
      const metadata = decodeEspSignatureBlock(
        bytes,
        index,
        observed.signedContent,
      );
      blocks.push({ offset, metadata });
      if (metadata.image_digest_matches === false)
        limitations.push(
          ESP_IMAGE_LIMITATIONS.signatureDigestMismatch(index, offset),
        );
    } else if (kind === "other" && bytes[0] === 0xe7)
      limitations.push(
        ESP_IMAGE_LIMITATIONS.invalidSignatureSlot(index, offset),
      );
  }
  const sectorEnd = sector + ESP_FLASH_SECTOR_BYTES;
  const slotsEnd = sector + SIGNATURE_SLOTS * ESP_SIGNATURE_BLOCK_BYTES;
  if (blocks.length === 0) {
    add(firstUnerased(held, sector), sector + held.length);
    add(observed.restFirstUnerased, fileSize);
    if (undescribed.length > 0 || fileSize >= slotsEnd)
      return { blocks, undescribed, truncated: false };
    limitations.push(ESP_IMAGE_LIMITATIONS.signatureSlotsCut(fileSize, sector));
    return { blocks, undescribed, truncated: true };
  }
  for (const { offset, bytes, kind } of slots)
    if (kind === "other") add(offset, offset + bytes.length);
  const slack = held.subarray(SIGNATURE_SLOTS * ESP_SIGNATURE_BLOCK_BYTES);
  add(firstUnerased(slack, slotsEnd), sector + held.length);
  add(observed.restFirstUnerased, fileSize);
  if (fileSize < sectorEnd) {
    limitations.push(
      ESP_IMAGE_LIMITATIONS.signatureSectorTruncated(
        sector,
        fileSize,
        sectorEnd,
      ),
    );
    return { blocks, undescribed, truncated: true };
  }
  return { blocks, undescribed, truncated: false };
};
