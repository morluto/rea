import { crc32 } from "node:zlib";
import { createExactArtifactRead } from "./ArtifactFileRange.js";

import { hex32Digits } from "../domain/hex32Literal.js";
import type {
  UImageEntryMetadata,
  UImageMetadata,
} from "../domain/formatMetadata/firmwareMetadata.js";
import type { ArtifactIntegrityPolicyName } from "../domain/artifactIntegrityPolicy.js";
import {
  ArtifactReaderFailure,
  malformedArtifactFor,
  truncatedArtifact,
} from "../resources/index.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  hasUImageSizeTable,
  parseMultiImageTable,
  parseUImageHeaderFields,
  UIMAGE_HEADER_SIZE,
  UIMAGE_MULTI_TABLE_WINDOW,
  type UImageHeaderFields,
  type UImageParseError,
  type UImageSubImage,
} from "../domain/uimageFormat.js";

const PAYLOAD_PATH = "payload.bin";
const CRC_READ_BYTES = 256 * 1024;
type UImageEntry = PositionalArtifactEntry & {
  readonly formatMetadata: UImageEntryMetadata;
};

export class UImageArtifactReader extends PositionalArtifactReader<UImageMetadata> {
  override readonly format = "uimage" as const;
  readonly #integrity: ArtifactIntegrityPolicyName;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    integrity: ArtifactIntegrityPolicyName = "fail",
  ) {
    super(path, "uImage", admitted, "U-Boot uImage");
    this.#integrity = integrity;
  }

  protected override entryEndedEarly(
    entry: PositionalArtifactEntry,
  ): ArtifactReaderFailure {
    return formatFailure(`member ended early: ${entry.path}`);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<UImageMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const readBytes = createExactArtifactRead(
      "uimage",
      handle,
      initial.size,
      signal,
    );
    const headerBytes = await readBytes(
      0,
      Math.min(initial.size, UIMAGE_HEADER_SIZE),
    );
    const fields = parseUImageHeaderFields(headerBytes);
    if (!fields.ok) throw parseFailure(fields.error);
    const header = fields.value;
    if (initial.size < UIMAGE_HEADER_SIZE + header.payloadSize)
      throw truncatedArtifact(
        "uimage",
        `uImage is truncated: header declares ${header.payloadSize} payload bytes but only ${initial.size - UIMAGE_HEADER_SIZE} follow the header`,
        {
          availableBytes: initial.size - UIMAGE_HEADER_SIZE,
          requiredBytes: header.payloadSize,
        },
      );
    let dataCrc32 = 0;
    let read = 0;
    let subImages: readonly UImageSubImage[] = [];
    let sizeTableLimitation: string | undefined;
    if (hasUImageSizeTable(header.type)) {
      const tablePrefix = await readBytes(
        UIMAGE_HEADER_SIZE,
        Math.min(header.payloadSize, UIMAGE_MULTI_TABLE_WINDOW),
      );
      const parsed = parseMultiImageTable(tablePrefix, header.payloadSize);
      if (parsed.ok) {
        subImages = parsed.value;
      } else if (
        this.#integrity === "fail" ||
        parsed.error._tag === "UImageCapacityFailure"
      ) {
        throw parseFailure(parsed.error);
      } else {
        sizeTableLimitation = `Multi-image/script size table could not be parsed (${parsed.error.message}); only the full stored payload.bin is exposed.`;
      }
      dataCrc32 = crc32(tablePrefix);
      read = tablePrefix.length;
    }
    const scratch = Buffer.allocUnsafe(
      Math.min(CRC_READ_BYTES, header.payloadSize - read),
    );
    while (read < header.payloadSize) {
      this.assertOpen(signal);
      const length = Math.min(scratch.length, header.payloadSize - read);
      const chunk = await readBytes(
        UIMAGE_HEADER_SIZE + read,
        length,
        length === scratch.length ? scratch : scratch.subarray(0, length),
      );
      dataCrc32 = crc32(chunk, dataCrc32);
      read += chunk.length;
    }
    const crcVerified = dataCrc32 === header.dataCrc32;
    const entries: UImageEntry[] = [
      entryFor("payload", 0, {
        byteOffset: UIMAGE_HEADER_SIZE,
        declaredSize: header.payloadSize,
      }),
      ...subImages.map((sub) => entryFor("sub-image", sub.index, sub)),
    ];
    return {
      entries,
      coverage: uImageCoverage(header, initial.size, sizeTableLimitation),
      formatMetadata: toMetadata(header, subImages.length, crcVerified),
      containerIntegrity: {
        algorithm: "crc32",
        declared_crc32: hex32Digits(header.dataCrc32),
        observed_crc32: hex32Digits(dataCrc32),
      },
    };
  }
}

const uImageCoverage = (
  header: UImageHeaderFields,
  fileBytes: number,
  sizeTableLimitation: string | undefined,
): PositionalArtifactEntries<UImageMetadata>["coverage"] => {
  const limitations: string[] = [];
  if (header.osName === "unknown")
    limitations.push(
      `OS identifier ${String(header.os)} is outside the documented table, so the OS is unknown.`,
    );
  if (header.archName === "unknown")
    limitations.push(
      `Architecture identifier ${String(header.arch)} is outside the documented table, so the architecture is unknown.`,
    );
  if (header.typeName === "unknown")
    limitations.push(
      `Image type identifier ${String(header.type)} is outside the documented table, so the image type is unknown.`,
    );
  if (header.compressionName === "unknown")
    limitations.push(
      `Compression identifier ${String(header.compression)} is outside the documented table, so the compression is unknown.`,
    );
  const unknownIdentifier = limitations.length > 0;
  if (sizeTableLimitation !== undefined) limitations.push(sizeTableLimitation);
  else if (hasUImageSizeTable(header.type))
    limitations.push(
      "Multi-image sub-images are split from the stored size table; the payload entry retains the full stored bytes.",
    );
  const imageEnd = UIMAGE_HEADER_SIZE + header.payloadSize;
  const trailingBytes = fileBytes - imageEnd;
  if (trailingBytes > 0)
    limitations.push(
      `${String(trailingBytes)} byte(s) after the uImage payload, starting at offset ${String(imageEnd)}, were not exposed as entries.`,
    );
  return {
    status:
      sizeTableLimitation === undefined &&
      trailingBytes === 0 &&
      !unknownIdentifier
        ? "complete"
        : "unknown",
    limitations,
  };
};

const formatFailure = malformedArtifactFor("uimage", "uImage");

const parseFailure = (failure: UImageParseError): ArtifactReaderFailure => {
  if (failure._tag === "UImageCapacityFailure")
    return new ArtifactReaderFailure("limit", failure.message, {
      boundary: "capacity",
      cause: failure,
    });
  if (failure._tag === "UImageTruncatedFailure")
    return truncatedArtifact("uimage", failure.message, {
      offset: 0,
      field: "header",
      availableBytes: failure.availableBytes,
      requiredBytes: failure.requiredBytes,
    });
  return formatFailure(failure.message, { cause: failure });
};

const entryFor = (
  role: "payload" | "sub-image",
  index: number,
  range: Pick<UImageSubImage, "byteOffset" | "declaredSize">,
): UImageEntry => {
  const payload = role === "payload";
  const path = payload ? PAYLOAD_PATH : `image-${String(index)}.bin`;
  const adapterKey = payload
    ? "uimage:payload"
    : `uimage:image-${String(index)}`;
  return {
    path,
    kind: "file",
    declaredSize: range.declaredSize,
    compressedSize: null,
    executable: false,
    encrypted: false,
    byteOffset: range.byteOffset,
    declaredIntegrity: null,
    unpacked: false,
    limitations: [],
    adapterKey,
    formatMetadata: { kind: "uimage-entry", role, index },
    sourcePath: path,
  };
};

const toMetadata = (
  facts: UImageHeaderFields,
  subImageCount: number,
  crcVerified: boolean,
): UImageMetadata => ({
  kind: "uimage",
  magic: facts.magic,
  timestamp: facts.timestamp,
  timestamp_iso: facts.timestampIso,
  payload_size: facts.payloadSize,
  load_address: facts.loadAddress,
  entry_point: facts.entryPoint,
  header_crc32: facts.headerCrc32,
  data_crc32: facts.dataCrc32,
  crc_verified: crcVerified,
  os: facts.os,
  os_name: facts.osName,
  arch: facts.arch,
  arch_name: facts.archName,
  type: facts.type,
  type_name: facts.typeName,
  compression: facts.compression,
  compression_name: facts.compressionName,
  name: facts.name,
  name_bytes_hex: facts.nameBytesHex,
  sub_image_count: subImageCount,
});
