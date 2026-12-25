import type { BinaryReader } from "./binaryContainer.js";
import {
  archiveReader,
  BETHESDA_ARCHIVE_FORMAT,
  finishLayout,
  type ArchiveInput,
  type BethesdaArchiveLayout,
  type Extent,
  type FileRecord,
} from "./bethesdaArchiveLayout.js";
import type { BethesdaArchiveMetadata } from "./formatMetadata/bethesdaArchiveMetadata.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "./parseFailure.js";

const BA2_HEADER_BYTES = 24;
const BA2_GENERAL_RECORD_BYTES = 36;
const BA2_GENERAL_CHUNK_HEADER_BYTES = 16;
const BA2_SENTINEL = 0xbaadf00d;
const BA2_LZ4 = 3;

const BA2_VERSION_HEADER_BYTES: ReadonlyMap<number, number> = new Map([
  [1, 24],
  [2, 32],
  [3, 36],
  [7, 24],
  [8, 24],
]);

export const isBa2Type = (type: string): boolean =>
  type === "GNRL" || type === "DX10";

export const parseBa2 = async (
  archive: ArchiveInput,
): Promise<BethesdaArchiveLayout> => {
  const { fileSize } = archive;
  const header = archiveReader(
    await archive.table(0, BA2_HEADER_BYTES, "BA2 header"),
  );
  const version = header.u32(4);
  const headerBytes = BA2_VERSION_HEADER_BYTES.get(version);
  const type = header.range(8, 4, "archive type").toString("latin1");
  if (headerBytes === undefined || !isBa2Type(type))
    throw unsupportedInput(
      BETHESDA_ARCHIVE_FORMAT,
      `BA2 version ${String(version)} with type ${JSON.stringify(type)} is unsupported; GNRL and DX10 archives of versions 1, 2, 3, 7 and 8 are supported`,
      { offset: 4, field: "version" },
    );
  const fileCount = header.u32(12);
  const namesOffset = header.word(16, 64);
  const lz4 =
    version === 3 &&
    archiveReader(await archive.table(32, 4, "BA2 compression")).u32(0) ===
      BA2_LZ4;
  const codec = lz4 ? "lz4" : "zlib";
  const metadata: BethesdaArchiveMetadata = {
    kind: "bethesda-archive",
    variant: type === "GNRL" ? "ba2-general" : "ba2-textures",
    version,
    file_size: fileSize,
    declared_file_count: fileCount,
    directory_count: null,
    archive_flags: null,
    content_flags: null,
    codec,
  };
  if (type === "DX10")
    return {
      entries: [],
      limitations: [
        `BA2 texture archive (DX10) records are not read; its ${String(fileCount)} declared texture(s) are not listed.`,
      ],
      metadata,
    };
  archive.admitFiles(fileCount);
  const recordsEnd = headerBytes + fileCount * BA2_GENERAL_RECORD_BYTES;
  const table = archiveReader(
    await archive.table(
      headerBytes,
      recordsEnd - headerBytes,
      "file record table",
    ),
  );
  if (namesOffset > BigInt(fileSize))
    throw truncatedInput(
      BETHESDA_ARCHIVE_FORMAT,
      `BA2 name table starts at offset ${String(namesOffset)}, past the end of the ${String(fileSize)}-byte file`,
      { offset: 16, field: "name_table_offset" },
    );
  const namesStart = Number(namesOffset);
  const names =
    namesStart === 0
      ? undefined
      : new LengthPrefixedNames(
          await archive.tableTail(namesStart),
          fileSize - namesStart,
          archive,
        );
  const records: FileRecord[] = [];
  const extents: Extent[] = [{ offset: 0, size: recordsEnd }];
  for (let index = 0; index < fileCount; index++) {
    if (index % 256 === 0) await archive.source.checkpoint();
    const start = index * BA2_GENERAL_RECORD_BYTES;
    const record = readBa2Record(table, start, headerBytes, metadata);
    extents.push({ offset: record.offset, size: record.storedSize });
    records.push({ index, name: names?.next(), ...record });
  }
  if (names !== undefined)
    extents.push({ offset: namesStart, size: names.consumed });
  return finishLayout(records, extents, [], metadata);
};

const readBa2Record = (
  table: BinaryReader,
  start: number,
  headerBytes: number,
  { file_size: fileSize, codec }: BethesdaArchiveMetadata,
): Omit<FileRecord, "index" | "name"> => {
  const chunks = table.u8(start + 13);
  const chunkHeaderBytes = table.u16(start + 14);
  if (
    chunks !== 1 ||
    chunkHeaderBytes !== BA2_GENERAL_CHUNK_HEADER_BYTES ||
    table.u32(start + 32) !== BA2_SENTINEL
  )
    throw malformedInput(
      BETHESDA_ARCHIVE_FORMAT,
      "BA2 general file record does not hold one 16-byte chunk header and its end marker",
      { offset: headerBytes + start, field: "file_record" },
    );
  const offset = table.word(start + 16, 64);
  const packed = table.u32(start + 24);
  const size = table.u32(start + 28);
  const storedSize = packed === 0 ? size : packed;
  const fits = offset + BigInt(storedSize) <= BigInt(fileSize);
  return {
    hash: table.range(start, 12, "name hash").toString("hex"),
    offset: offset > BigInt(fileSize) ? fileSize : Number(offset),
    storedSize,
    size,
    compression: packed === 0 ? "none" : codec,
    issue: fits
      ? undefined
      : "its stored bytes extend past the end of the archive",
  };
};

class LengthPrefixedNames {
  consumed = 0;

  constructor(
    private readonly bytes: Buffer,
    private readonly available: number,
    private readonly archive: ArchiveInput,
  ) {}

  next(): Buffer | undefined {
    const start = this.consumed + 2;
    if (start > this.available) return undefined;
    this.archive.admitTableBytes(start);
    const end = start + archiveReader(this.bytes).u16(this.consumed);
    if (end > this.available) return undefined;
    this.archive.admitTableBytes(end);
    this.consumed = end;
    return this.bytes.subarray(start, end);
  }
}
