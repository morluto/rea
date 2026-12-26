import { createHash } from "node:crypto";
import {
  createExactArtifactRead,
  readArtifactFileBytes,
} from "./ArtifactFileRange.js";

import type {
  McubootEntryMetadata,
  McubootMetadata,
} from "../domain/formatMetadata/firmwareMetadata.js";
import type { ArtifactIntegrityPolicyName } from "../domain/artifactIntegrityPolicy.js";
import { boundedList } from "../domain/boundedList.js";
import {
  ArtifactReaderFailure,
  artifactParseFailure,
  malformedArtifact,
  malformedArtifactFor,
  truncatedArtifactFor,
} from "../resources/index.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  MCUBOOT_HEADER_MIN_BYTES,
  MCUBOOT_INLINE_TLV_LIMIT,
  MCUBOOT_PROTECTED_TLV_MAGIC,
  MCUBOOT_TLV_INFO_BYTES,
  MCUBOOT_TLV_MAGIC,
  parseMcubootHeader,
  parseMcubootTlvArea,
  parseMcubootTlvInfo,
  type McubootDeclaredDigest,
  type McubootHeaderFields,
  type ParsedMcubootTlvArea,
} from "../domain/firmware/mcuboot.js";

const READ_CHUNK_BYTES = 64 * 1024;
type McubootEntry = PositionalArtifactEntry & {
  readonly formatMetadata: McubootEntryMetadata;
};

export class McubootArtifactReader extends PositionalArtifactReader<McubootMetadata> {
  override readonly format = "mcuboot" as const;
  protected override readonly malformedEntryLabel = "MCUboot image";
  readonly #integrity: ArtifactIntegrityPolicyName;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    integrity: ArtifactIntegrityPolicyName = "fail",
  ) {
    super(path, "MCUboot", admitted, "MCUboot image");
    this.#integrity = integrity;
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<McubootMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const readBytes = createExactArtifactRead(
      "mcuboot",
      handle,
      initial.size,
      signal,
    );
    const headerPrefix = await readBytes(
      0,
      Math.min(initial.size, MCUBOOT_HEADER_MIN_BYTES),
    );
    const parsedHeader = parseMcubootHeader(headerPrefix);
    if (!parsedHeader.ok)
      throw artifactParseFailure(parsedHeader.error, signal);
    const header = parsedHeader.value;
    const payloadEnd = header.headerSize + header.imageSize;
    const protectedEnd = payloadEnd + header.protectedTlvSize;
    if (initial.size < protectedEnd)
      throw truncatedArtifactFor("mcuboot", "MCUboot image")(
        `header (${String(header.headerSize)} B), payload (${String(header.imageSize)} B) and protected TLVs (${String(header.protectedTlvSize)} B) require ${String(protectedEnd)} bytes, found ${String(initial.size)}`,
        {
          availableBytes: initial.size,
          requiredBytes: protectedEnd,
        },
      );

    let protectedArea: ParsedMcubootTlvArea | undefined;
    let protectedBytes: Buffer = Buffer.alloc(0);
    if (header.protectedTlvSize > 0) {
      protectedBytes = await readBytes(payloadEnd, header.protectedTlvSize);
      const parsed = parseMcubootTlvArea(
        protectedBytes,
        "protected",
        payloadEnd,
      );
      if (!parsed.ok) throw artifactParseFailure(parsed.error, signal);
      if (parsed.value.totalBytes !== header.protectedTlvSize)
        throw malformedArtifactFor(
          "mcuboot",
          "MCUboot image",
        )(
          `byte offset ${String(payloadEnd + 2)}: protected it_tlv_tot ${String(parsed.value.totalBytes)} disagrees with ih_protect_tlv_size ${String(header.protectedTlvSize)}`,
        );
      protectedArea = parsed.value;
    }

    let unprotectedArea: ParsedMcubootTlvArea | undefined;
    let imageEnd = protectedEnd;
    const unprotectedBytes = initial.size - protectedEnd;
    if (unprotectedBytes > 0) {
      const infoPeek = await readBytes(
        protectedEnd,
        Math.min(unprotectedBytes, MCUBOOT_TLV_INFO_BYTES),
      );
      const magic = (infoPeek[0] ?? 0) | ((infoPeek[1] ?? 0) << 8);
      if (magic === MCUBOOT_TLV_MAGIC) {
        const info = parseMcubootTlvInfo(
          infoPeek,
          MCUBOOT_TLV_MAGIC,
          protectedEnd,
        );
        if (!info.ok) throw artifactParseFailure(info.error, signal);
        if (initial.size < protectedEnd + info.value.totalBytes)
          throw truncatedArtifactFor("mcuboot", "MCUboot image")(
            `unprotected TLV area at offset ${String(protectedEnd)} declares ${String(info.value.totalBytes)} bytes, but file ends at ${String(initial.size)}`,
            {
              availableBytes: initial.size,
              requiredBytes: protectedEnd + info.value.totalBytes,
            },
          );
        const tlvBytes = await readBytes(protectedEnd, info.value.totalBytes);
        const parsed = parseMcubootTlvArea(
          tlvBytes,
          "unprotected",
          protectedEnd,
        );
        if (!parsed.ok) throw artifactParseFailure(parsed.error, signal);
        unprotectedArea = parsed.value;
        imageEnd = protectedEnd + parsed.value.totalBytes;
      } else if (
        unprotectedBytes >= MCUBOOT_TLV_INFO_BYTES &&
        magic === MCUBOOT_PROTECTED_TLV_MAGIC
      ) {
        throw malformedArtifactFor(
          "mcuboot",
          "MCUboot image",
        )(
          `byte offset ${String(protectedEnd)}: unexpected protected TLV magic 0x6908 after ih_protect_tlv_size ${String(header.protectedTlvSize)}`,
        );
      }
    }

    const headerPadding = await readBytes(
      MCUBOOT_HEADER_MIN_BYTES,
      header.headerSize - MCUBOOT_HEADER_MIN_BYTES,
    );
    const paddingFill = headerPadding[0] === 0 ? 0 : 0xff;
    const unfilledPadding = headerPadding.findIndex(
      (byte) => byte !== paddingFill,
    );

    const encryptionTlvs = [
      ...new Set([
        ...(protectedArea?.encryptionTlvs ?? []),
        ...(unprotectedArea?.encryptionTlvs ?? []),
      ]),
    ];
    const declaresEncryption =
      header.encryptedFlag || encryptionTlvs.length > 0;
    const declaredDigests = [
      ...(protectedArea?.digests ?? []),
      ...(unprotectedArea?.digests ?? []),
    ];

    const digestResults = await this.#verifyDigests(
      handle,
      initial.size,
      header,
      protectedBytes,
      declaredDigests,
      declaresEncryption,
      signal,
    );
    const { encrypted } = digestResults;

    const trailingBytes = initial.size - imageEnd;
    let firstNonErased: number | undefined;
    for (let offset = imageEnd; offset < initial.size;) {
      this.assertOpen(signal);
      const chunk = await readBytes(
        offset,
        Math.min(READ_CHUNK_BYTES, initial.size - offset),
      );
      const index = chunk.findIndex((byte) => byte !== 0xff);
      if (index !== -1) {
        firstNonErased = offset + index;
        break;
      }
      offset += chunk.length;
    }

    const limitations = [...digestResults.limitations];
    if (encrypted)
      limitations.push(
        "MCUboot image declares payload encryption; payload.bin is marked encrypted, wrapped keys are not exported in metadata, and TLV hashes do not establish the plaintext.",
      );
    else if (declaresEncryption)
      limitations.push(
        "MCUboot image declares payload encryption, but the stored bytes match its plaintext digest; payload.bin is stored unencrypted, and wrapped keys are not exported in metadata.",
      );
    if (header.compressedFlag)
      limitations.push(
        "MCUboot header sets a compression flag; payload.bin holds the stored compressed bytes without decompression.",
      );
    if (unfilledPadding !== -1)
      limitations.push(
        `The ${String(headerPadding.length)} byte(s) between the MCUboot image_header and the payload are neither all 0x00 nor all 0xff, with the first byte that breaks the fill at file offset ${String(MCUBOOT_HEADER_MIN_BYTES + unfilledPadding)}. These bytes are not exposed as entries.`,
      );
    if (trailingBytes > 0)
      limitations.push(
        firstNonErased === undefined
          ? `${String(trailingBytes)} byte(s) of 0xff flash padding/trailer follow the MCUboot image starting at offset ${String(imageEnd)} and are not exposed as entries.`
          : `The MCUboot image has ${String(trailingBytes)} trailing byte(s) starting at offset ${String(imageEnd)}, with the first non-erased byte at file offset ${String(firstNonErased)}. These bytes may contain a swap trailer or appended data and are not exposed as entries.`,
      );

    const entries: McubootEntry[] = [
      entryFor("payload", "payload.bin", {
        byteOffset: header.headerSize,
        declaredSize: header.imageSize,
        encrypted,
        limitations: encrypted
          ? ["MCUboot payload is encrypted and is not decrypted by REA."]
          : [],
      }),
      ...(protectedArea === undefined
        ? []
        : [
            entryFor("protected-tlv", "protected-tlv.bin", {
              byteOffset: payloadEnd,
              declaredSize: protectedArea.totalBytes,
              encrypted: false,
              limitations: [],
            }),
          ]),
      ...(unprotectedArea === undefined
        ? []
        : [
            entryFor("tlv", "tlv.bin", {
              byteOffset: protectedEnd,
              declaredSize: unprotectedArea.totalBytes,
              encrypted: false,
              limitations: [],
            }),
          ]),
    ];

    const tlvRecords = boundedList(
      [...(protectedArea?.records ?? []), ...(unprotectedArea?.records ?? [])],
      MCUBOOT_INLINE_TLV_LIMIT,
    );
    const signatures = [
      ...(protectedArea?.signatures ?? []),
      ...(unprotectedArea?.signatures ?? []),
    ].map((sig) => ({ ...sig, status: "unverified" as const }));
    const dependencies = [
      ...(protectedArea?.dependencies ?? []),
      ...(unprotectedArea?.dependencies ?? []),
    ];

    const metadata: McubootMetadata = {
      kind: "mcuboot",
      magic: header.magic,
      load_address: header.loadAddress,
      header_size: header.headerSize,
      protected_tlv_size: header.protectedTlvSize,
      image_size: header.imageSize,
      flags: header.flags,
      flag_names: [...header.flagNames],
      unknown_flags: header.unknownFlags,
      version: {
        major: header.version.major,
        minor: header.version.minor,
        revision: header.version.revision,
        build_num: header.version.buildNum,
        text: header.version.text,
      },
      pad1: header.pad1,
      encrypted: declaresEncryption,
      compressed: header.compressedFlag,
      encryption_tlvs: encryptionTlvs,
      security_counter:
        protectedArea?.securityCounter ??
        unprotectedArea?.securityCounter ??
        null,
      unprotected_tlv_size: unprotectedArea?.totalBytes ?? null,
      trailing_bytes: trailingBytes,
      trailing_erased_only: firstNonErased === undefined,
      digests: digestResults.digests,
      signatures,
      dependencies,
      tlv_records: [...tlvRecords.items],
      omitted_tlv_records: tlvRecords.omitted,
    };

    const hasInvalidDigest = digestResults.digests.some(
      (digest) => digest.status === "invalid",
    );
    return {
      entries,
      coverage: {
        status:
          hasInvalidDigest ||
          firstNonErased !== undefined ||
          unfilledPadding !== -1 ||
          encrypted
            ? "unknown"
            : "complete",
        limitations,
      },
      formatMetadata: metadata,
    };
  }

  async #verifyDigests(
    handle: StableRegularFileDescriptor["handle"],
    fileSize: number,
    header: McubootHeaderFields,
    protectedBytes: Buffer,
    declared: readonly McubootDeclaredDigest[],
    declaresEncryption: boolean,
    signal: AbortSignal | undefined,
  ): Promise<{
    readonly digests: McubootMetadata["digests"];
    readonly limitations: readonly string[];
    readonly encrypted: boolean;
  }> {
    const unverified = {
      digests: declared.map((item) => ({
        area: item.area,
        algorithm: item.algorithm,
        declared: item.declared.toString("hex"),
        computed: null,
        status: "encrypted-unverified" as const,
      })),
      limitations: [],
      encrypted: declaresEncryption,
    };
    if (
      declared.length === 0 ||
      (declaresEncryption && !digestCoversPlaintext(header))
    )
      return unverified;

    const hashers = new Map<
      "sha256" | "sha384" | "sha512",
      ReturnType<typeof createHash>
    >();
    for (const item of declared)
      if (!hashers.has(item.algorithm))
        hashers.set(item.algorithm, createHash(item.algorithm));

    const prefixEnd = header.headerSize + header.imageSize;
    let offset = 0;
    while (offset < prefixEnd) {
      this.assertOpen(signal);
      const chunk = await readArtifactFileBytes(
        "mcuboot",
        handle,
        offset,
        Math.min(READ_CHUNK_BYTES, prefixEnd - offset),
        fileSize,
        signal,
      );
      for (const hasher of hashers.values()) hasher.update(chunk);
      offset += chunk.length;
    }
    if (protectedBytes.length > 0)
      for (const hasher of hashers.values()) hasher.update(protectedBytes);

    const computedByAlgorithm = new Map<string, string>();
    for (const [algorithm, hasher] of hashers)
      computedByAlgorithm.set(algorithm, hasher.digest("hex"));

    if (
      declaresEncryption &&
      !declared.every(
        (item) =>
          computedByAlgorithm.get(item.algorithm) ===
          item.declared.toString("hex"),
      )
    )
      return unverified;

    const limitations: string[] = [];
    const digests: McubootMetadata["digests"] = [];
    for (const item of declared) {
      const declaredHex = item.declared.toString("hex");
      const computedHex = computedByAlgorithm.get(item.algorithm)!;
      const valid = computedHex === declaredHex;
      if (!valid) {
        const message = `MCUboot ${item.area} ${item.algorithm} TLV does not match header + payload + protected TLVs: declared ${declaredHex}, computed ${computedHex}`;
        if (this.#integrity === "fail")
          throw new ArtifactReaderFailure("integrity", message, {
            integrityCheck: "declared-digest",
          });
        limitations.push(message);
      }
      digests.push({
        area: item.area,
        algorithm: item.algorithm,
        declared: declaredHex,
        computed: computedHex,
        status: valid ? "valid" : "invalid",
      });
    }
    return { digests, limitations, encrypted: false };
  }
}

const digestCoversPlaintext = ({
  flagNames,
}: Pick<McubootHeaderFields, "flagNames">): boolean =>
  flagNames.includes("encrypted-aes128") &&
  !flagNames.includes("encrypted-aes256");

const entryFor = (
  role: McubootEntryMetadata["role"],
  path: string,
  options: {
    readonly byteOffset: number;
    readonly declaredSize: number;
    readonly encrypted: boolean;
    readonly limitations: readonly string[];
  },
): McubootEntry => ({
  path,
  sourcePath: path,
  kind: "file",
  declaredSize: options.declaredSize,
  compressedSize: null,
  executable: false,
  encrypted: options.encrypted,
  byteOffset: options.byteOffset,
  declaredIntegrity: null,
  unpacked: false,
  limitations: [...options.limitations],
  adapterKey: `mcuboot:${role}`,
  formatMetadata: { kind: "mcuboot-entry", role },
});
