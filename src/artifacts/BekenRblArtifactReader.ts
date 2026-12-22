import { crc32 } from "node:zlib";

import { createExactArtifactRead } from "./ArtifactFileRange.js";
import type {
  BekenRblEntryMetadata,
  BekenRblMetadata,
} from "../domain/formatMetadata/firmwareMetadata.js";
import type { ArtifactIntegrityPolicyName } from "../domain/artifactIntegrityPolicy.js";
import {
  ArtifactReaderFailure,
  artifactParseFailure,
  truncatedArtifactFor,
} from "../resources/index.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  BEKEN_RBL_HEADER_SIZE,
  FNV1A_32_OFFSET_BASIS,
  parseBekenRblHeader,
  updateFnv1a32,
} from "../domain/firmware/bekenRbl.js";

const READ_CHUNK_BYTES = 64 * 1024;
type BekenRblEntry = PositionalArtifactEntry & {
  readonly formatMetadata: BekenRblEntryMetadata;
};

const formatHex32 = (value: number): string =>
  `0x${(value >>> 0).toString(16).padStart(8, "0")}`;

export class BekenRblArtifactReader extends PositionalArtifactReader<BekenRblMetadata> {
  override readonly format = "beken-rbl" as const;
  protected override readonly malformedEntryLabel = "Beken RBL image";
  readonly #integrity: ArtifactIntegrityPolicyName;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    integrity: ArtifactIntegrityPolicyName = "fail",
  ) {
    super(path, "Beken RBL", admitted, "Beken RBL image");
    this.#integrity = integrity;
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<BekenRblMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const readBytes = createExactArtifactRead(
      "beken-rbl",
      handle,
      initial.size,
      signal,
    );
    const headerPrefix = await readBytes(
      0,
      Math.min(initial.size, BEKEN_RBL_HEADER_SIZE),
    );
    const parsedHeader = parseBekenRblHeader(headerPrefix);
    if (!parsedHeader.ok)
      throw artifactParseFailure(parsedHeader.error, signal);
    const header = parsedHeader.value;

    const limitations: string[] = [];
    const headerCrcValid = header.computedHeaderCrc32 === header.headerCrc32;
    if (!headerCrcValid) {
      const message = `Beken RBL header CRC-32 mismatch: declared ${formatHex32(header.headerCrc32)}, computed ${formatHex32(header.computedHeaderCrc32)}`;
      if (this.#integrity === "fail")
        throw new ArtifactReaderFailure("integrity", message, {
          integrityCheck: "image-checksum",
        });
      limitations.push(message);
    }

    const packageEnd = BEKEN_RBL_HEADER_SIZE + header.packageSize;
    if (initial.size < packageEnd)
      throw truncatedArtifactFor("beken-rbl", "Beken RBL image")(
        `header (${String(BEKEN_RBL_HEADER_SIZE)} B) and payload (${String(header.packageSize)} B) require ${String(packageEnd)} bytes, found ${String(initial.size)}`,
        {
          availableBytes: initial.size,
          requiredBytes: packageEnd,
        },
      );

    const isPlainKnown =
      !header.encrypted && !header.compressed && header.unknownAlgoBits === 0;

    let computedPayloadCrc32 = 0;
    let rawHashState = FNV1A_32_OFFSET_BASIS;
    let rawRemaining = isPlainKnown ? header.rawSize : 0;
    let offset = BEKEN_RBL_HEADER_SIZE;
    while (offset < packageEnd) {
      this.assertOpen(signal);
      const chunk = await readBytes(
        offset,
        Math.min(READ_CHUNK_BYTES, packageEnd - offset),
      );
      computedPayloadCrc32 = crc32(chunk, computedPayloadCrc32) >>> 0;
      if (rawRemaining > 0) {
        const take = Math.min(rawRemaining, chunk.length);
        rawHashState = updateFnv1a32(rawHashState, chunk.subarray(0, take));
        rawRemaining -= take;
      }
      offset += chunk.length;
    }

    const payloadCrcValid = computedPayloadCrc32 === header.payloadCrc32;
    if (!payloadCrcValid) {
      const message = `Beken RBL payload CRC-32 mismatch: declared ${formatHex32(header.payloadCrc32)}, computed ${formatHex32(computedPayloadCrc32)}`;
      if (this.#integrity === "fail")
        throw new ArtifactReaderFailure("integrity", message, {
          integrityCheck: "image-checksum",
        });
      limitations.push(message);
    }

    let rawHashComputed: number | null = null;
    let rawHashStatus: BekenRblMetadata["raw_hash"]["status"];
    if (isPlainKnown) {
      rawHashComputed = rawHashState >>> 0;
      const valid = rawHashComputed === header.rawHash;
      rawHashStatus = valid ? "valid" : "invalid";
      if (!valid) {
        const message = `Beken RBL raw FNV-1a 32-bit hash mismatch: declared ${formatHex32(header.rawHash)}, computed ${formatHex32(rawHashComputed)}`;
        if (this.#integrity === "fail")
          throw new ArtifactReaderFailure("integrity", message, {
            integrityCheck: "declared-digest",
          });
        limitations.push(message);
      }
    } else if (header.encrypted) {
      rawHashStatus = "encrypted-unverified";
    } else if (header.compressed) {
      rawHashStatus = "compressed-unverified";
    } else {
      rawHashStatus = "unverified";
    }

    const trailingBytes = initial.size - packageEnd;
    let trailingErasedOnly = true;
    if (trailingBytes > 0) {
      let checked = 0;
      while (checked < trailingBytes) {
        this.assertOpen(signal);
        const chunk = await readBytes(
          packageEnd + checked,
          Math.min(READ_CHUNK_BYTES, trailingBytes - checked),
        );
        if (chunk.some((byte) => byte !== 0xff)) {
          trailingErasedOnly = false;
          break;
        }
        checked += chunk.length;
      }
    }

    const entryPath = isPlainKnown ? "payload.bin" : "payload.stored";
    const entryLimitations: string[] = [];

    if (header.encrypted) {
      const label =
        header.encryption === "unknown"
          ? `unknown encryption id ${String(header.encryptionId)}`
          : `${header.encryption} encryption`;
      limitations.push(
        `Beken RBL image declares ${label}; ${entryPath} is marked encrypted, is not decrypted, and its raw FNV-1a hash is not checked against ciphertext.`,
      );
      entryLimitations.push(
        "Beken RBL payload is encrypted and is not decrypted by REA.",
      );
    }
    if (header.compressed) {
      const label =
        header.compression === "unknown"
          ? `unknown compression id ${String(header.compressionId)}`
          : `${header.compression} compression`;
      limitations.push(
        `Beken RBL image declares ${label}; ${entryPath} holds the stored compressed bytes without decompression${header.encrypted ? "" : ", and its raw FNV-1a hash is not checked against compressed bytes"}.`,
      );
      entryLimitations.push(
        `Beken RBL payload declares ${label} and is not decompressed by REA.`,
      );
    }
    if (header.unknownAlgoBits !== 0) {
      limitations.push(
        `Beken RBL algo field sets unrecognized upper bits (${formatHex32(header.unknownAlgoBits << 16)}); ${entryPath} is stored as-is and its raw FNV-1a hash is not checked.`,
      );
    }
    if (isPlainKnown && header.packageSize > header.rawSize) {
      limitations.push(
        `Plain Beken RBL payload includes ${String(header.packageSize - header.rawSize)} trailing padding byte(s) beyond size_raw (${String(header.rawSize)} B); payload_crc32 covers all ${String(header.packageSize)} stored bytes while raw_hash covers the first ${String(header.rawSize)} bytes.`,
      );
    }
    if (trailingBytes > 0) {
      limitations.push(
        trailingErasedOnly
          ? `${String(trailingBytes)} byte(s) of 0xff flash padding follow the Beken RBL package starting at offset ${String(packageEnd)} and are not exposed as entries.`
          : `${String(trailingBytes)} non-erased byte(s) follow the Beken RBL package starting at offset ${String(packageEnd)} and are not exposed as entries.`,
      );
    }

    const entries: BekenRblEntry[] = [
      {
        path: entryPath,
        sourcePath: entryPath,
        kind: "file",
        declaredSize: header.packageSize,
        compressedSize: header.compressed ? header.packageSize : null,
        executable: false,
        encrypted: header.encrypted,
        byteOffset: BEKEN_RBL_HEADER_SIZE,
        declaredIntegrity: null,
        unpacked: false,
        limitations: entryLimitations,
        adapterKey: "beken-rbl:payload",
        formatMetadata: {
          kind: "beken-rbl-entry",
          role: "payload",
          encryption: header.encryption,
          compression: header.compression,
          raw_size: header.rawSize,
        },
      },
    ];

    const metadata: BekenRblMetadata = {
      kind: "beken-rbl",
      algo: header.algo,
      encryption: header.encryption,
      encryption_id: header.encryptionId,
      compression: header.compression,
      compression_id: header.compressionId,
      unknown_algo_bits: header.unknownAlgoBits,
      encrypted: header.encrypted,
      compressed: header.compressed,
      timestamp: header.timestamp,
      name: header.name,
      version: header.version,
      sn: header.sn,
      size_raw: header.rawSize,
      size_package: header.packageSize,
      header_crc32: {
        declared: header.headerCrc32,
        computed: header.computedHeaderCrc32,
        status: headerCrcValid ? "valid" : "invalid",
      },
      payload_crc32: {
        declared: header.payloadCrc32,
        computed: computedPayloadCrc32,
        status: payloadCrcValid ? "valid" : "invalid",
      },
      raw_hash: {
        declared: header.rawHash,
        computed: rawHashComputed,
        status: rawHashStatus,
      },
      trailing_bytes: trailingBytes,
      trailing_erased_only: trailingErasedOnly,
    };

    const nonErasedTrailing = trailingBytes > 0 && !trailingErasedOnly;
    const unknownCoverage =
      !headerCrcValid ||
      !payloadCrcValid ||
      rawHashStatus === "invalid" ||
      header.encrypted ||
      header.unknownAlgoBits !== 0 ||
      header.compression === "unknown" ||
      nonErasedTrailing;

    return {
      entries,
      coverage: {
        status: unknownCoverage ? "unknown" : "complete",
        limitations,
      },
      formatMetadata: metadata,
    };
  }
}
