import { crc32 } from "node:zlib";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";

import type {
  TrxEntryMetadata,
  TrxMetadata,
} from "../domain/formatMetadata/firmwareMetadata.js";
import {
  ArtifactReaderFailure,
  artifactParseFailure,
  malformedArtifact,
} from "../resources/index.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  parseTrxLayout,
  TRX_CRC_START,
  TRX_MAGIC,
  TRX_V2_HEADER_BYTES,
  trxStoredCrc32,
  trxV2BinHeaderFlagBytes,
  type TrxByteRange,
  type TrxLayout,
  type TrxPartition,
} from "../domain/firmware/trx.js";

const READ_CHUNK_BYTES = 64 * 1024;
type TrxEntry = PositionalArtifactEntry & {
  readonly formatMetadata: TrxEntryMetadata;
};

export class TrxArtifactReader extends PositionalArtifactReader<TrxMetadata> {
  override readonly format = "trx" as const;

  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super(path, "TRX", admitted, "TRX firmware image");
  }

  protected override entryEndedEarly(
    entry: PositionalArtifactEntry,
  ): ArtifactReaderFailure {
    return malformedArtifact(
      "trx",
      `TRX firmware image ended early: ${entry.path}`,
    );
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<TrxMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const prefix = await readArtifactFileBytes(
      "trx",
      handle,
      0,
      Math.min(initial.size, TRX_V2_HEADER_BYTES),
      initial.size,
      signal,
    );
    const parsed = parseTrxLayout(prefix, initial.size);
    if (!parsed.ok) throw artifactParseFailure(parsed.error, signal);
    const layout = parsed.value;
    const flagBytes = trxV2BinHeaderFlagBytes(layout, initial.size);
    let standardCrc32 = 0;
    let flagsSetCrc32 = 0;
    let position = TRX_CRC_START;
    while (position < layout.declaredLength) {
      this.assertOpen(signal);
      const chunk = await readArtifactFileBytes(
        "trx",
        handle,
        position,
        Math.min(READ_CHUNK_BYTES, layout.declaredLength - position),
        initial.size,
        signal,
      );
      standardCrc32 = crc32(chunk, standardCrc32);
      if (flagBytes !== undefined)
        flagsSetCrc32 = crc32(
          withFlagBytesSet(chunk, position, flagBytes),
          flagsSetCrc32,
        );
      position += chunk.length;
    }
    const storedBytesCrc32 = trxStoredCrc32(standardCrc32);
    const observedCrc32 =
      flagBytes !== undefined &&
      storedBytesCrc32 !== layout.headerCrc32 &&
      trxStoredCrc32(flagsSetCrc32) === layout.headerCrc32
        ? layout.headerCrc32
        : storedBytesCrc32;
    return {
      entries: layout.partitions.map(entryFor),
      coverage: trxCoverage(layout, initial.size),
      formatMetadata: toMetadata(
        layout,
        observedCrc32 === layout.headerCrc32,
        initial.size,
      ),
      containerIntegrity: {
        algorithm: "dfu-crc32",
        declared_crc32: crcHex(layout.headerCrc32),
        observed_crc32: crcHex(observedCrc32),
      },
    };
  }
}

const trxCoverage = (
  layout: TrxLayout,
  fileBytes: number,
): PositionalArtifactEntries<TrxMetadata>["coverage"] => {
  const limitations: string[] = [];
  const first = layout.partitions[0];
  if (first === undefined)
    limitations.push(
      `The TRX header declares no partition: every offset slot is zero, so the ${String(layout.declaredLength - layout.headerSize)} byte(s) after the header were not exposed as entries.`,
    );
  else if (first.offset > layout.headerSize)
    limitations.push(
      `${String(first.offset - layout.headerSize)} byte(s) between the ${String(layout.headerSize)}-byte header and offsets[${String(first.slot)}] were not exposed as entries.`,
    );
  const trailingBytes = fileBytes - layout.declaredLength;
  if (trailingBytes > 0)
    limitations.push(
      `${String(trailingBytes)} byte(s) after the TRX image, starting at offset ${String(layout.declaredLength)}, were not exposed as entries.`,
    );
  return {
    status: limitations.length === 0 ? "complete" : "unknown",
    limitations,
  };
};

const entryFor = (partition: TrxPartition): TrxEntry => {
  const path = `partition-${String(partition.slot)}.bin`;
  return {
    path,
    kind: "file",
    declaredSize: partition.size,
    compressedSize: null,
    executable: false,
    encrypted: false,
    byteOffset: partition.offset,
    declaredIntegrity: null,
    unpacked: false,
    limitations: [],
    adapterKey: `trx:partition-${String(partition.slot)}`,
    formatMetadata: { kind: "trx-entry", slot: partition.slot },
    sourcePath: path,
  };
};

const withFlagBytesSet = (
  chunk: Buffer,
  position: number,
  flagBytes: TrxByteRange,
): Buffer => {
  const start = Math.max(flagBytes.start, position);
  const end = Math.min(flagBytes.end, position + chunk.length);
  if (start >= end) return chunk;
  const copy = Buffer.from(chunk);
  copy.fill(0xff, start - position, end - position);
  return copy;
};

const crcHex = (value: number): string =>
  (value >>> 0).toString(16).padStart(8, "0");

const toMetadata = (
  layout: TrxLayout,
  crcVerified: boolean,
  fileBytes: number,
): TrxMetadata => ({
  kind: "trx",
  magic: TRX_MAGIC,
  version: layout.version,
  header_size: layout.headerSize,
  declared_length: layout.declaredLength,
  header_crc32: layout.headerCrc32,
  crc_verified: crcVerified,
  flags: layout.flags,
  offsets: [...layout.offsets],
  partition_count: layout.partitions.length,
  trailing_bytes: fileBytes - layout.declaredLength,
});
