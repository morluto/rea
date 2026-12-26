import { createHash } from "node:crypto";

import type { ArtifactContainerIntegrityPair } from "../domain/artifactIntegrity.js";
import {
  DEFAULT_MATTER_OTA_READER_LIMITS,
  DEFAULT_ZIGBEE_OTA_READER_LIMITS,
  type MatterOtaReaderLimits,
  type ZigbeeOtaReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import { boundedList } from "../domain/boundedList.js";
import {
  MATTER_OTA_DIGEST_ALGORITHMS,
  MATTER_OTA_PREFIX_BYTES,
  parseMatterOtaHeader,
  parseMatterOtaPrefix,
} from "../domain/firmware/matterOta.js";
import {
  ZIGBEE_OTA_HEADER_MIN_BYTES,
  ZIGBEE_OTA_INLINE_SUB_ELEMENT_LIMIT,
  ZIGBEE_OTA_SUB_ELEMENT_COUNT_LIMIT,
  ZIGBEE_OTA_SUB_ELEMENT_HEADER_BYTES,
  parseZigbeeOtaHeader,
  parseZigbeeOtaSubElements,
} from "../domain/firmware/zigbeeOta.js";
import type {
  MatterOtaEntryMetadata,
  MatterOtaMetadata,
  ZigbeeOtaEntryMetadata,
  ZigbeeOtaMetadata,
} from "../domain/formatMetadata/firmwareMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactReaderFailure,
  artifactParseFailure,
  artifactReaderLimitFailure,
  malformedArtifact,
  truncatedArtifact,
} from "../resources/index.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";

const READ_CHUNK_BYTES = 64 * 1024;

const trailingLimitation = (
  label: string,
  trailingBytes: number,
  declaredEnd: number,
): string =>
  `${String(trailingBytes)} byte(s) follow the ${label}'s declared ${String(declaredEnd)}-byte size and are not exposed as entries.`;

type ZigbeeOtaEntry = PositionalArtifactEntry & {
  readonly formatMetadata: ZigbeeOtaEntryMetadata;
};

export class ZigbeeOtaArtifactReader extends PositionalArtifactReader<ZigbeeOtaMetadata> {
  override readonly format = "zigbee-ota" as const;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly limits: ZigbeeOtaReaderLimits = DEFAULT_ZIGBEE_OTA_READER_LIMITS,
  ) {
    super(path, "Zigbee OTA", admitted, "Zigbee OTA file");
  }

  protected override entryEndedEarly(
    entry: PositionalArtifactEntry,
  ): ArtifactReaderFailure {
    return malformedArtifact(
      "zigbee-ota",
      `Zigbee OTA file ended early: ${entry.path}`,
    );
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<ZigbeeOtaMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fixed = await readArtifactFileBytes(
      "zigbee-ota",
      handle,
      0,
      Math.min(initial.size, ZIGBEE_OTA_HEADER_MIN_BYTES),
      initial.size,
      signal,
    );
    const declaredHeaderLength =
      fixed.length >= 8
        ? BinaryReader.fromView(fixed, true, "zigbee-ota").u16(6)
        : fixed.length;
    const headerBytes =
      declaredHeaderLength > fixed.length && initial.size > fixed.length
        ? await readArtifactFileBytes(
            "zigbee-ota",
            handle,
            0,
            Math.min(initial.size, declaredHeaderLength),
            initial.size,
            signal,
          )
        : fixed;
    const parsedHeader = parseZigbeeOtaHeader(headerBytes);
    if (!parsedHeader.ok)
      throw artifactParseFailure(parsedHeader.error, signal);
    const header = parsedHeader.value;
    if (initial.size < header.totalImageSize)
      throw truncatedArtifact(
        "zigbee-ota",
        `Zigbee OTA file is truncated: its header declares a total image size of ${String(header.totalImageSize)} bytes, found ${String(initial.size)}`,
        {
          availableBytes: initial.size,
          requiredBytes: header.totalImageSize,
        },
      );

    let chunkStart = 0;
    let chunk: Buffer = Buffer.alloc(0);
    const readHeader = async (offset: number): Promise<Uint8Array> => {
      const end = offset + ZIGBEE_OTA_SUB_ELEMENT_HEADER_BYTES;
      if (offset < chunkStart || end > chunkStart + chunk.length) {
        this.assertOpen(signal);
        chunkStart = offset;
        chunk = await readArtifactFileBytes(
          "zigbee-ota",
          handle,
          offset,
          Math.min(READ_CHUNK_BYTES, header.totalImageSize - offset),
          initial.size,
          signal,
        );
      }
      return chunk.subarray(offset - chunkStart, end - chunkStart);
    };
    const parsedSubElements = await parseZigbeeOtaSubElements(
      header,
      readHeader,
      this.limits.sub_element_count,
    );
    if (!parsedSubElements.ok) {
      const { failure } = parsedSubElements.error;
      if (
        failure.kind === "limit" &&
        failure.limit.name === ZIGBEE_OTA_SUB_ELEMENT_COUNT_LIMIT
      )
        throw artifactReaderLimitFailure(
          "artifact_limits.zigbee_ota.sub_element_count",
          failure.limit.maximum,
          "count",
          undefined,
          "memory",
        );
      throw artifactParseFailure(parsedSubElements.error, signal);
    }
    const subElements = parsedSubElements.value;

    const trailingBytes = initial.size - header.totalImageSize;
    const limitations: string[] = [];
    if (header.unparsedHeaderBytes > 0)
      limitations.push(
        `The OTA header declares ${String(header.unparsedHeaderBytes)} byte(s) beyond the fields its field control names; they are not interpreted.`,
      );
    if (header.headerStringRemainderOffset !== null)
      limitations.push(
        `The OTA header string field holds nonzero bytes after its first NUL, starting at file offset ${String(header.headerStringRemainderOffset)}; they are not part of header_string.`,
      );
    if (header.unknownFieldControl !== 0)
      limitations.push(
        `The OTA header field control sets reserved bit(s) 0x${header.unknownFieldControl.toString(16).padStart(4, "0")}; the fields they may add are not interpreted.`,
      );
    if (trailingBytes > 0)
      limitations.push(
        trailingLimitation(
          "Zigbee OTA file",
          trailingBytes,
          header.totalImageSize,
        ),
      );

    const entries: ZigbeeOtaEntry[] = subElements.map((element) => {
      const name = element.tagName ?? "reserved";
      const path = `${String(element.index)}-${name === "manufacturer-specific" || name === "reserved" ? `${name}-0x${element.tag.toString(16).padStart(4, "0")}` : name}.bin`;
      return {
        path,
        sourcePath: path,
        kind: "file",
        declaredSize: element.length,
        compressedSize: null,
        executable: false,
        encrypted: false,
        byteOffset: element.valueOffset,
        declaredIntegrity: null,
        unpacked: false,
        limitations:
          element.tag === 0x0000
            ? [
                "The upgrade image is vendor-defined; REA stores its bytes without decoding, decrypting or decompressing them.",
              ]
            : [],
        adapterKey: `zigbee-ota:${String(element.index)}`,
        formatMetadata: {
          kind: "zigbee-ota-entry",
          index: element.index,
          tag: element.tag,
          tag_name: element.tagName,
        },
      };
    });

    const listed = boundedList(
      subElements.map((element) => ({
        index: element.index,
        tag: element.tag,
        tag_name: element.tagName,
        offset: element.offset,
        length: element.length,
      })),
      ZIGBEE_OTA_INLINE_SUB_ELEMENT_LIMIT,
    );
    const metadata: ZigbeeOtaMetadata = {
      kind: "zigbee-ota",
      file_identifier: 0x0beef11e,
      header_version: header.headerVersion,
      header_length: header.headerLength,
      field_control: header.fieldControl,
      unknown_field_control: header.unknownFieldControl,
      manufacturer_code: header.manufacturerCode,
      image_type: header.imageType,
      image_type_name: header.imageTypeName,
      file_version: header.fileVersion,
      stack_version: header.stackVersion,
      stack_version_name: header.stackVersionName,
      header_string: header.headerString,
      total_image_size: header.totalImageSize,
      security_credential_version: header.securityCredentialVersion,
      security_credential_version_name: header.securityCredentialVersionName,
      upgrade_file_destination: header.upgradeFileDestination,
      minimum_hardware_version: header.minimumHardwareVersion,
      maximum_hardware_version: header.maximumHardwareVersion,
      unparsed_header_bytes: header.unparsedHeaderBytes,
      trailing_bytes: trailingBytes,
      sub_element_count: subElements.length,
      sub_elements: [...listed.items],
      omitted_sub_elements: listed.omitted,
    };
    return {
      entries,
      coverage: {
        status:
          trailingBytes > 0 ||
          header.unparsedHeaderBytes > 0 ||
          header.headerStringRemainderOffset !== null ||
          header.unknownFieldControl !== 0
            ? "unknown"
            : "complete",
        limitations,
      },
      formatMetadata: metadata,
    };
  }
}

type MatterOtaEntry = PositionalArtifactEntry & {
  readonly formatMetadata: MatterOtaEntryMetadata;
};

export class MatterOtaArtifactReader extends PositionalArtifactReader<MatterOtaMetadata> {
  override readonly format = "matter-ota" as const;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly limits: MatterOtaReaderLimits = DEFAULT_MATTER_OTA_READER_LIMITS,
  ) {
    super(path, "Matter OTA", admitted, "Matter OTA image");
  }

  protected override entryEndedEarly(
    entry: PositionalArtifactEntry,
  ): ArtifactReaderFailure {
    return malformedArtifact(
      "matter-ota",
      `Matter OTA image ended early: ${entry.path}`,
    );
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<MatterOtaMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const prefixBytes = await readArtifactFileBytes(
      "matter-ota",
      handle,
      0,
      Math.min(initial.size, MATTER_OTA_PREFIX_BYTES),
      initial.size,
      signal,
    );
    const parsedPrefix = parseMatterOtaPrefix(prefixBytes);
    if (!parsedPrefix.ok)
      throw artifactParseFailure(parsedPrefix.error, signal);
    const prefix = parsedPrefix.value;
    if (initial.size < prefix.totalSize)
      throw truncatedArtifact(
        "matter-ota",
        `Matter OTA image is truncated: its prefix declares a total size of ${String(prefix.totalSize)} bytes, found ${String(initial.size)}`,
        { availableBytes: initial.size, requiredBytes: prefix.totalSize },
      );
    if (prefix.headerSize > this.limits.header_bytes)
      throw artifactReaderLimitFailure(
        "artifact_limits.matter_ota.header_bytes",
        this.limits.header_bytes,
        "bytes",
        prefix.headerSize,
        "memory",
      );
    const headerBytes = await readArtifactFileBytes(
      "matter-ota",
      handle,
      MATTER_OTA_PREFIX_BYTES,
      prefix.headerSize,
      initial.size,
      signal,
    );
    const parsedHeader = parseMatterOtaHeader(headerBytes);
    if (!parsedHeader.ok)
      throw artifactParseFailure(parsedHeader.error, signal);
    const header = parsedHeader.value;
    const payloadOffset = MATTER_OTA_PREFIX_BYTES + prefix.headerSize;
    if (payloadOffset + header.payloadSize !== prefix.totalSize)
      throw malformedArtifact(
        "matter-ota",
        `Matter OTA image is malformed: the 16-byte prefix, ${String(prefix.headerSize)}-byte header and ${String(header.payloadSize)}-byte PayloadSize add up to ${String(payloadOffset + header.payloadSize)} bytes, but the prefix declares a total size of ${String(prefix.totalSize)}`,
      );

    const limitations: string[] = [];
    const algorithm = MATTER_OTA_DIGEST_ALGORITHMS[header.imageDigestType];
    const declaredDigest = header.imageDigest.toString("hex");
    let computedDigest: string | null = null;
    let containerIntegrity: ArtifactContainerIntegrityPair | undefined;
    let digestStatus: MatterOtaMetadata["digest_status"] =
      "unsupported-algorithm";
    if (algorithm === undefined) {
      limitations.push(
        `ImageDigestType ${String(header.imageDigestType)} is not a hash algorithm REA knows, so the image digest is not checked.`,
      );
    } else {
      const hasher = createHash(algorithm.nodeAlgorithm);
      let offset = 0;
      while (offset < header.payloadSize) {
        this.assertOpen(signal);
        const chunk = await readArtifactFileBytes(
          "matter-ota",
          handle,
          payloadOffset + offset,
          Math.min(READ_CHUNK_BYTES, header.payloadSize - offset),
          initial.size,
          signal,
        );
        hasher.update(chunk);
        offset += chunk.length;
      }
      computedDigest = hasher
        .digest()
        .subarray(0, algorithm.bytes)
        .toString("hex");
      digestStatus = computedDigest === declaredDigest ? "valid" : "invalid";
      containerIntegrity = {
        algorithm: algorithm.name,
        declared_digest: declaredDigest,
        observed_digest: computedDigest,
      };
      if (digestStatus === "invalid")
        limitations.push(
          `Matter OTA ${algorithm.name} image digest does not match the payload: declared ${declaredDigest}, computed ${computedDigest}`,
        );
    }
    if (header.unknownTags.length > 0)
      limitations.push(
        `The Matter OTA header carries context tag(s) ${header.unknownTags.join(", ")} that REA does not interpret.`,
      );
    if (header.nonContextFieldCount > 0)
      limitations.push(
        `The Matter OTA header carries ${String(header.nonContextFieldCount)} field(s) without a context tag that REA does not interpret.`,
      );
    const trailingBytes = initial.size - prefix.totalSize;
    if (trailingBytes > 0)
      limitations.push(
        trailingLimitation("Matter OTA image", trailingBytes, prefix.totalSize),
      );

    const entries: MatterOtaEntry[] = [
      {
        path: "payload.bin",
        sourcePath: "payload.bin",
        kind: "file",
        declaredSize: header.payloadSize,
        compressedSize: null,
        executable: false,
        encrypted: false,
        byteOffset: payloadOffset,
        declaredIntegrity: null,
        unpacked: false,
        limitations: [
          "The payload is vendor-defined; REA stores its bytes without decoding, decrypting or decompressing them.",
        ],
        adapterKey: "matter-ota:payload",
        formatMetadata: { kind: "matter-ota-entry", role: "payload" },
      },
    ];
    const metadata: MatterOtaMetadata = {
      kind: "matter-ota",
      file_identifier: 0x1beef11e,
      total_size: prefix.totalSize,
      header_size: prefix.headerSize,
      vendor_id: header.vendorId,
      product_id: header.productId,
      software_version: header.softwareVersion,
      software_version_string: header.softwareVersionString,
      payload_size: header.payloadSize,
      min_applicable_software_version: header.minApplicableSoftwareVersion,
      max_applicable_software_version: header.maxApplicableSoftwareVersion,
      release_notes_url: header.releaseNotesUrl,
      release_notes_url_credentials_redacted:
        header.releaseNotesUrlCredentialsRedacted,
      image_digest_type: header.imageDigestType,
      image_digest_algorithm: algorithm?.name ?? null,
      image_digest: declaredDigest,
      computed_digest: computedDigest,
      digest_status: digestStatus,
      unknown_header_tags: [...header.unknownTags],
      non_context_header_fields: header.nonContextFieldCount,
      trailing_bytes: trailingBytes,
    };
    return {
      entries,
      coverage: {
        status:
          digestStatus === "invalid" ||
          trailingBytes > 0 ||
          header.unknownTags.length > 0 ||
          header.nonContextFieldCount > 0
            ? "unknown"
            : "complete",
        limitations,
      },
      formatMetadata: metadata,
      ...(containerIntegrity === undefined ? {} : { containerIntegrity }),
    };
  }
}
