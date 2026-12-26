import {
  archiveReader,
  BETHESDA_ARCHIVE_FORMAT,
  finishLayout,
  type ArchiveInput,
  type BethesdaArchiveLayout,
  type Extent,
  type FileRecord,
} from "./bethesdaArchiveLayout.js";
import type {
  BethesdaArchiveMetadata,
  BethesdaCompression,
} from "./formatMetadata/bethesdaArchiveMetadata.js";
import { malformedInput, unsupportedInput } from "./parseFailure.js";

export const BSA_HEADER_BYTES = 36;
const BSA_FILE_RECORD_BYTES = 16;

const BSA_DIRECTORY_RECORD_BYTES: ReadonlyMap<number, number> = new Map([
  [103, 16],
  [104, 16],
  [105, 24],
]);

const FLAG_DIRECTORY_NAMES = 1;
const FLAG_FILE_NAMES = 2;
const FLAG_COMPRESSED = 4;
const FLAG_EMBEDDED_NAMES = 0x100;
const FLAG_XMEM = 0x200;
const SIZE_COMPRESSION_TOGGLE = 0x4000_0000;
const SIZE_MASK = 0x3fff_ffff;
const OFFSET_MASK = 0x7fff_ffff;

export const parseBsa = async (
  archive: ArchiveInput,
): Promise<BethesdaArchiveLayout> => {
  const header = archiveReader(
    await archive.table(0, BSA_HEADER_BYTES, "BSA header"),
  );
  const version = header.u32(4);
  const directoryRecordBytes = BSA_DIRECTORY_RECORD_BYTES.get(version);
  if (directoryRecordBytes === undefined)
    throw unsupportedInput(
      BETHESDA_ARCHIVE_FORMAT,
      `BSA version ${String(version)} is unsupported; versions 103, 104 and 105 are supported`,
      { offset: 4, field: "version" },
    );
  const flags = header.u32(12);
  const directoryCount = header.u32(16);
  const fileCount = header.u32(20);
  const directoryNameBytes = header.u32(24);
  const fileNameBytes = header.u32(28);
  archive.admitFiles(fileCount);

  const hasDirectoryNames = (flags & FLAG_DIRECTORY_NAMES) !== 0;
  const fileRecordsStart =
    BSA_HEADER_BYTES + directoryCount * directoryRecordBytes;
  const namesStart =
    fileRecordsStart +
    (hasDirectoryNames ? directoryNameBytes + directoryCount : 0) +
    fileCount * BSA_FILE_RECORD_BYTES;
  const tablesEnd = namesStart + fileNameBytes;
  const tables = archiveReader(
    await archive.table(0, tablesEnd, "directory and file tables"),
  );
  const names =
    (flags & FLAG_FILE_NAMES) === 0
      ? undefined
      : new ZeroTerminatedNames(tables.bytes.subarray(namesStart, tablesEnd));
  const codec = bsaCodec(version, flags);
  const embeddedNames = version > 103 && (flags & FLAG_EMBEDDED_NAMES) !== 0;

  const records: FileRecord[] = [];
  const extents: Extent[] = [{ offset: 0, size: tablesEnd }];
  let cursor = fileRecordsStart;
  let unknownFolders = 0;
  for (let directory = 0; directory < directoryCount; directory++) {
    const count = tables.u32(
      BSA_HEADER_BYTES + directory * directoryRecordBytes + 8,
    );
    let directoryName: Buffer | undefined;
    if (hasDirectoryNames) {
      const length = tables.u8(cursor);
      directoryName = withoutTerminator(
        tables.range(cursor + 1, length, "directory name"),
      );
      cursor += 1 + length;
    }
    if (count > fileCount - records.length)
      throw countMismatch(fileCount, directory);
    for (let file = 0; file < count; file++) {
      if (records.length % 256 === 0) await archive.source.checkpoint();
      const sizeField = tables.u32(cursor + 8);
      const start = tables.u32(cursor + 12) & OFFSET_MASK;
      const compressed =
        ((flags & FLAG_COMPRESSED) !== 0) !==
        ((sizeField & SIZE_COMPRESSION_TOGGLE) !== 0);
      const span = { offset: start, size: sizeField & SIZE_MASK };
      extents.push(span);
      const data = await readBsaData(archive, span, {
        embeddedNames,
        compression: compressed ? codec : "none",
      });
      const fileName = names?.next();
      if (
        directoryName === undefined &&
        fileName !== undefined &&
        !hasSeparator(fileName) &&
        data.embeddedName === undefined
      )
        unknownFolders++;
      records.push({
        index: records.length,
        name: bsaName(directoryName, fileName, data.embeddedName),
        hash: tables.range(cursor, 8, "file hash").toString("hex"),
        ...data,
      });
      cursor += BSA_FILE_RECORD_BYTES;
    }
  }
  if (records.length !== fileCount)
    throw countMismatch(fileCount, directoryCount);
  const limitations =
    cursor === namesStart
      ? []
      : [
          `BSA directory names end at offset ${String(cursor)}, but the header places the file names at ${String(namesStart)}; member names may be wrong.`,
        ];
  if (unknownFolders > 0)
    limitations.push(
      `BSA stores no folder names, so ${String(unknownFolders)} member(s) are listed by file name alone.`,
    );
  return finishLayout(records, extents, limitations, {
    kind: "bethesda-archive",
    variant: "bsa",
    version,
    file_size: archive.fileSize,
    declared_file_count: fileCount,
    directory_count: directoryCount,
    archive_flags: flags,
    content_flags: header.u16(32),
    codec,
  });
};

const bsaCodec = (
  version: number,
  flags: number,
): BethesdaArchiveMetadata["codec"] => {
  if (version === 105) return "lz4";
  return version === 104 && (flags & FLAG_XMEM) !== 0 ? "xmem" : "zlib";
};

const countMismatch = (fileCount: number, directory: number) =>
  malformedInput(
    BETHESDA_ARCHIVE_FORMAT,
    `BSA header declares ${String(fileCount)} files, but its ${String(directory)} directory record(s) before the mismatch declare a different total`,
    { offset: 20, field: "file_count" },
  );

type StoredData = Pick<
  FileRecord,
  "offset" | "storedSize" | "size" | "compression" | "issue"
> & { readonly embeddedName: Buffer | undefined };

const readBsaData = async (
  archive: ArchiveInput,
  span: Extent,
  {
    embeddedNames,
    compression,
  }: {
    readonly embeddedNames: boolean;
    readonly compression: BethesdaCompression;
  },
): Promise<StoredData> => {
  const sizeFieldBytes = compression === "none" ? 0 : 4;
  let { offset, size } = span;
  let embeddedName: Buffer | undefined;
  const refuse = (issue: string): StoredData => ({
    offset,
    storedSize: size,
    size: compression === "none" ? size : null,
    compression,
    issue,
    embeddedName,
  });
  const available = Math.max(0, archive.fileSize - span.offset);
  const cut =
    span.offset > archive.fileSize || span.size > available
      ? "its stored bytes extend past the end of the archive"
      : undefined;
  if (!embeddedNames && sizeFieldBytes === 0)
    return {
      ...span,
      storedSize: size,
      compression,
      issue: cut,
      embeddedName,
    };
  const prefixBytes = Math.min(
    span.size,
    available,
    (embeddedNames ? 256 : 0) + sizeFieldBytes,
  );
  const prefix = archiveReader(
    prefixBytes === 0
      ? Buffer.alloc(0)
      : await archive.source.read(span.offset, prefixBytes),
  );
  let consumed = 0;
  if (embeddedNames) {
    const length = prefix.bytes[0];
    if (length === undefined || 1 + length > prefix.bytes.length)
      return refuse(cut ?? "its embedded name does not fit its stored bytes");
    embeddedName = prefix.range(1, length, "embedded name");
    consumed = 1 + length;
  }
  offset += consumed;
  size -= consumed;
  if (sizeFieldBytes === 0)
    return {
      offset,
      storedSize: size,
      size,
      compression,
      issue: cut,
      embeddedName,
    };
  if (size < sizeFieldBytes || consumed + sizeFieldBytes > prefix.bytes.length)
    return refuse(cut ?? "its stored bytes do not hold an uncompressed size");
  return {
    offset: offset + sizeFieldBytes,
    storedSize: size - sizeFieldBytes,
    size: prefix.u32(consumed),
    compression,
    issue: cut,
    embeddedName,
  };
};

const SEPARATOR = Buffer.from("\\");

const hasSeparator = (name: Buffer): boolean =>
  name.includes(SEPARATOR) || name.includes("/");

const bsaName = (
  directory: Buffer | undefined,
  file: Buffer | undefined,
  embedded: Buffer | undefined,
): Buffer | undefined => {
  if (file === undefined) {
    if (embedded === undefined) return undefined;
    return directory === undefined ||
      directory.length === 0 ||
      hasSeparator(embedded)
      ? embedded
      : Buffer.concat([directory, SEPARATOR, embedded]);
  }
  if (directory !== undefined && directory.length > 0)
    return Buffer.concat([directory, SEPARATOR, file]);
  if (embedded === undefined || hasSeparator(file)) return file;
  const separator = Math.max(
    embedded.lastIndexOf(SEPARATOR),
    embedded.lastIndexOf("/"),
  );
  return separator < 0
    ? file
    : Buffer.concat([embedded.subarray(0, separator + 1), file]);
};

const withoutTerminator = (bytes: Buffer): Buffer =>
  bytes.at(-1) === 0 ? bytes.subarray(0, -1) : bytes;

class ZeroTerminatedNames {
  #offset = 0;

  constructor(private readonly bytes: Buffer) {}

  next(): Buffer | undefined {
    const end = this.bytes.indexOf(0, this.#offset);
    if (end === -1) {
      this.#offset = this.bytes.length;
      return undefined;
    }
    const name = this.bytes.subarray(this.#offset, end);
    this.#offset = end + 1;
    return name;
  }
}
