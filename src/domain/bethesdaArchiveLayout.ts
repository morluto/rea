import { BinaryReader } from "./binaryContainer.js";
import { logicalPathNfc } from "./artifactIdentity.js";
import type {
  BethesdaArchiveEntryMetadata,
  BethesdaArchiveMetadata,
  BethesdaCompression,
} from "./formatMetadata/bethesdaArchiveMetadata.js";
import { decodeLimit, truncatedInput } from "./parseFailure.js";
import { isPortablePathSegment } from "./portablePathSegment.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";
import { unaccountedBytes } from "./unaccountedBytes.js";

export const BETHESDA_ARCHIVE_FORMAT = "bethesda-archive";
export const BETHESDA_TABLE_BYTES_LIMIT = "bethesda_archive.table_bytes";
export const BETHESDA_FILE_COUNT_LIMIT = "bethesda_archive.file_count";
const MAX_TABLE_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 524_288;

export const archiveReader = (bytes: Buffer): BinaryReader =>
  new BinaryReader(bytes, true, BETHESDA_ARCHIVE_FORMAT);

export interface BethesdaArchiveSource {
  readonly read: (offset: number, length: number) => Promise<Buffer>;
  readonly checkpoint: () => Promise<void>;
}

export interface BethesdaArchiveEntry {
  readonly path: string;
  readonly sourcePath: string | undefined;
  readonly offset: number;
  readonly storedSize: number;
  readonly size: number;
  readonly unavailable: string | undefined;
  readonly metadata: BethesdaArchiveEntryMetadata;
}

export interface BethesdaArchiveLayout {
  readonly entries: readonly BethesdaArchiveEntry[];
  readonly limitations: readonly string[];
  readonly metadata: BethesdaArchiveMetadata;
}

export interface BethesdaArchiveLimits {
  readonly maxTableBytes?: number;
  readonly maxFiles?: number;
}

export interface FileRecord {
  readonly index: number;
  readonly name: Buffer | undefined;
  readonly hash: string;
  readonly offset: number;
  readonly storedSize: number;
  readonly size: number;
  readonly compression: BethesdaCompression;
  readonly issue: string | undefined;
}

export interface Extent {
  readonly offset: number;
  readonly size: number;
}

export class ArchiveInput {
  readonly #maxTableBytes: number;
  readonly #maxFiles: number;
  #tablesEnd = 0;

  constructor(
    readonly fileSize: number,
    readonly source: BethesdaArchiveSource,
    limits: BethesdaArchiveLimits,
  ) {
    this.#maxTableBytes = limits.maxTableBytes ?? MAX_TABLE_BYTES;
    this.#maxFiles = limits.maxFiles ?? MAX_FILES;
  }

  async table(offset: number, length: number, field: string): Promise<Buffer> {
    if (length > this.fileSize - offset)
      throw truncatedInput(
        BETHESDA_ARCHIVE_FORMAT,
        `Bethesda archive ${field} needs ${String(length)} bytes at offset ${String(offset)}, but the file has ${String(this.fileSize)}`,
        {
          offset,
          field,
          extent: {
            availableBytes: Math.max(0, this.fileSize - offset),
            requiredBytes: length,
          },
        },
      );
    const tablesEnd = Math.max(this.#tablesEnd, offset + length);
    this.#admitTotal(tablesEnd);
    this.#tablesEnd = tablesEnd;
    return this.source.read(offset, length);
  }

  async tableTail(offset: number): Promise<Buffer> {
    return this.source.read(
      offset,
      Math.min(this.fileSize - offset, this.#maxTableBytes - this.#tablesEnd),
    );
  }

  admitTailBytes(length: number): void {
    this.#admitTotal(this.#tablesEnd + length);
  }

  #admitTotal(length: number): void {
    if (length > this.#maxTableBytes)
      throw decodeLimit(
        BETHESDA_ARCHIVE_FORMAT,
        `Bethesda archive tables need ${String(length)} bytes, more than the ${String(this.#maxTableBytes)}-byte allowance`,
        {
          name: BETHESDA_TABLE_BYTES_LIMIT,
          maximum: this.#maxTableBytes,
          required: length,
        },
      );
  }

  admitFiles(count: number): void {
    if (count > this.#maxFiles)
      throw decodeLimit(
        BETHESDA_ARCHIVE_FORMAT,
        `Bethesda archive declares ${String(count)} files, more than the ${String(this.#maxFiles)}-file allowance`,
        {
          name: BETHESDA_FILE_COUNT_LIMIT,
          maximum: this.#maxFiles,
          required: count,
        },
      );
  }
}

export const finishLayout = (
  records: readonly FileRecord[],
  extents: readonly Extent[],
  tableLimitations: readonly string[],
  metadata: BethesdaArchiveMetadata,
): BethesdaArchiveLayout => {
  const limitations = [...tableLimitations];
  const names = records.map((record) => decodeName(record.name));
  const used = new Set<string>();
  const storedPaths = names.map(({ name }) => {
    const path =
      name === undefined
        ? undefined
        : logicalPathNfc(name.replaceAll("\\", "/"));
    const key = path?.toLowerCase();
    if (
      path === undefined ||
      key === undefined ||
      used.has(key) ||
      !path.split("/").every(isPortablePathSegment)
    )
      return undefined;
    used.add(key);
    return path;
  });
  const fallbackDirectory = unusedDirectory(used);
  const renamed: string[] = [];
  const refused = new Map<string, number>();
  const entries = records.map((record, position): BethesdaArchiveEntry => {
    const decoded = names[position]!;
    const storedPath = storedPaths[position];
    const path =
      storedPath ??
      `${fallbackDirectory}/${String(record.index).padStart(6, "0")}.bin`;
    if (storedPath === undefined) renamed.push(path);
    const unavailable =
      record.issue ??
      (record.compression === "lz4" || record.compression === "xmem"
        ? `its ${record.compression === "lz4" ? "LZ4" : "XMem"} compression is not decoded`
        : undefined);
    if (unavailable !== undefined)
      refused.set(unavailable, (refused.get(unavailable) ?? 0) + 1);
    return {
      path,
      sourcePath: decoded.name,
      offset: record.offset,
      storedSize: record.storedSize,
      size: record.size,
      unavailable,
      metadata: {
        kind: "bethesda-archive-entry",
        index: record.index,
        stored_name: decoded.name ?? null,
        ...(decoded.hex === undefined ? {} : { stored_name_hex: decoded.hex }),
        name_hash: record.hash,
        compression: record.compression,
      },
    };
  });
  for (const [reason, count] of refused)
    limitations.push(
      `${String(count)} Bethesda archive member(s) are listed without readable bytes because of this: ${reason}.`,
    );
  if (renamed.length > 0)
    limitations.push(
      `${String(renamed.length)} Bethesda archive member(s) have a missing, repeated or unsafe name and are listed by index; the first is ${renamed[0]!}.`,
    );
  const gaps = unaccountedBytes(0, metadata.file_size, extents);
  if (gaps.firstOffset !== null)
    limitations.push(
      `${String(gaps.bytes)} byte(s) in ${String(gaps.ranges)} range(s) starting at offset ${String(gaps.firstOffset)} belong to no Bethesda archive table or member.`,
    );
  return { entries, limitations, metadata };
};

const unusedDirectory = (used: ReadonlySet<string>): string => {
  const roots = new Set<string>();
  for (const path of used) roots.add(path.split("/", 1)[0]!);
  let name = "unnamed";
  for (let suffix = 2; roots.has(name); suffix++)
    name = `unnamed-${String(suffix)}`;
  return name;
};

const decodeName = (
  bytes: Buffer | undefined,
): { readonly name: string | undefined; readonly hex?: string } => {
  if (bytes === undefined || bytes.length === 0) return { name: undefined };
  const utf8 = decodeUtf8PreservingBomOrNull(bytes);
  return utf8 === null
    ? {
        name: new TextDecoder("windows-1252").decode(bytes),
        hex: bytes.toString("hex"),
      }
    : { name: utf8 };
};
