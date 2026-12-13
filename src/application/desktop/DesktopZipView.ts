import {
  DESKTOP_VIEW_DEFAULTS,
  type DesktopViewPolicy,
} from "../../domain/desktop/desktopViewPolicy.js";
import {
  Reader,
  Uint8ArrayWriter,
  ZipReader,
  type Entry,
  type FileEntry,
} from "@zip.js/zip.js";

import {
  assertArtifactReadActive,
  decodeZipEntryText,
  ZIP_READER_OPTIONS,
  Zip64TailReader,
  zipEntryPath,
} from "../../resources/index.js";
import {
  DAMAGED_ZIP_ENTRY,
  UNREADABLE_ZIP,
  unreadZipEntry,
  zipEntry,
  zipEntryRefusal,
  zipView,
  type ZipEntryHeader,
} from "../../domain/desktop/zipView.js";
import {
  boundedDirectoryTail,
  scanZipDirectory,
} from "../../domain/desktop/zipDirectory.js";
import {
  accountZipMemberRegion,
  type ZipLocalRecord,
  type ZipMemberRegionAccount,
} from "../../domain/zip/zipMemberRegion.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { err, ok, type Result } from "../../domain/result.js";

/**
 * An archive as zip.js reads it: its entries in place, then a directory of the
 * kept records alone, so zip.js parses no more records than the view lists.
 * Reads are copies, as zip.js's own byte array reader returns.
 */
class BoundedArchiveReader extends Reader<Uint8Array> {
  readonly #entries: Uint8Array;
  readonly #tail: Uint8Array;

  constructor(entries: Uint8Array, tail: Uint8Array) {
    super(entries);
    this.#entries = entries;
    this.#tail = tail;
    this.size = entries.length + tail.length;
  }

  override readUint8Array(index: number, length: number): Promise<Uint8Array> {
    const end = Math.min(index + length, this.size);
    const split = this.#entries.length;
    const read = new Uint8Array(Math.max(0, end - index));
    if (index < split)
      read.set(this.#entries.subarray(index, Math.min(end, split)));
    if (end > split)
      read.set(
        this.#tail.subarray(Math.max(0, index - split), end - split),
        Math.max(0, split - index),
      );
    return Promise.resolve(read);
  }
}

/** The central-directory facts a reader judges before it inflates an entry. */
const entryHeader = (entry: FileEntry): ZipEntryHeader => ({
  name: zipEntryPath(entry),
  size: entry.uncompressedSize,
  compressedSize: entry.compressedSize,
  method: entry.compressionMethod,
  encrypted: entry.encrypted,
});

/** An entry's view, its bytes checked against its CRC-32 and declared size, which bounds them. */
const readEntry = async (
  entry: FileEntry,
  header: ZipEntryHeader,
  signal: AbortSignal | undefined,
  policy: DesktopViewPolicy,
): Promise<JsonValue> => {
  let bytes: Uint8Array;
  try {
    bytes = await entry.getData(new Uint8ArrayWriter(), {
      checkSignature: true,
      ...(signal === undefined ? {} : { signal }),
    });
  } catch {
    assertArtifactReadActive(signal);
    return unreadZipEntry(header, DAMAGED_ZIP_ENTRY);
  }
  return zipEntry(header, bytes, policy);
};

/**
 * The records the view lists, then a reader over those records alone.
 * Undefined when the central directory cannot be read.
 */
const openListedZip = (
  bytes: Uint8Array,
  policy: DesktopViewPolicy,
  payloadDirectories = false,
) => {
  // The directory is scanned first, so zip.js sees only the records the view lists.
  const directory = scanZipDirectory(
    bytes,
    policy.zip_entries,
    payloadDirectories ? { payloadDirectories: true } : undefined,
  );
  if (directory === undefined) return undefined;
  return {
    directory,
    reader: new ZipReader(
      new Zip64TailReader(
        new BoundedArchiveReader(
          bytes.subarray(0, directory.start),
          boundedDirectoryTail(directory),
        ),
      ),
      ZIP_READER_OPTIONS,
    ),
  };
};

/** One file entry's uncompressed bytes, for a scan that has to see what the entry holds. */
export interface ZipMemberBytes {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/**
 * zip.js types a directory mark as having no `getData`. `isZipFileEntry`
 * therefore treats that mark as absent. The runtime method is still present,
 * and a mark that carries bytes is a member this scan has to read.
 */
const carriesMemberData = (entry: Entry): entry is FileEntry =>
  "getData" in entry;

const LOCAL_HEADER_SIGNATURE = [0x50, 0x4b, 0x03, 0x04] as const;

/**
 * The central directory's local claims cover the bytes before it, aside from
 * a leading stub that holds no local file header. A gap elsewhere can hide a
 * deflated member the directory does not list.
 */
const listedMembersCover = (
  bytes: Uint8Array,
  locals: readonly ZipLocalRecord[],
  account: ZipMemberRegionAccount,
  directoryStart: number,
): boolean => {
  if (account.unlocatedHeaders > 0 || account.unverifiedExtents > 0)
    return false;
  if (account.unaccountedRanges === 0) return true;
  const prefix =
    locals.length === 0
      ? directoryStart
      : locals.reduce(
          (least, record) => Math.min(least, record.offset),
          directoryStart,
        );
  if (
    account.unaccountedRanges !== 1 ||
    account.firstUnaccountedOffset !== 0 ||
    account.unaccountedBytes !== prefix
  )
    return false;
  const head = bytes.subarray(0, Math.min(prefix, bytes.length));
  for (let at = 0; at + LOCAL_HEADER_SIGNATURE.length <= head.length; at += 1) {
    if (
      LOCAL_HEADER_SIGNATURE.every((byte, index) => head[at + index] === byte)
    )
      return false;
  }
  return true;
};

/** An entry's bytes, or why this archive's budgets refuse the read. */
const readMember = async (
  entry: FileEntry,
  spent: number,
  policy: DesktopViewPolicy,
  signal: AbortSignal | undefined,
): Promise<Result<ZipMemberBytes, string>> => {
  const header = entryHeader(entry);
  const refusal = zipEntryRefusal(header, spent, policy);
  if (refusal !== undefined) return err(`${header.name}: ${refusal}`);
  try {
    const data = await entry.getData(new Uint8ArrayWriter(), {
      checkSignature: true,
      ...(signal === undefined ? {} : { signal }),
    });
    if (data.byteLength !== header.size)
      return err(`${header.name}: ${DAMAGED_ZIP_ENTRY}`);
    return ok({ name: header.name, bytes: data });
  } catch {
    assertArtifactReadActive(signal);
    return err(`${header.name}: ${DAMAGED_ZIP_ENTRY}`);
  }
};

/**
 * A zip archive's view, read from the digest-checked bytes in memory rather
 * than reopened from disk: file entries in archive order up to the listing
 * limit, each read by the state view's own readers within the entry and
 * archive budgets. Nothing is extracted and no archive inside is opened.
 */
export const readZipView = async (
  bytes: Uint8Array,
  signal?: AbortSignal,
  policy: DesktopViewPolicy = DESKTOP_VIEW_DEFAULTS,
): Promise<Result<JsonValue, string>> => {
  const opened = openListedZip(bytes, policy);
  if (opened === undefined) return err(UNREADABLE_ZIP);
  const { directory, reader } = opened;
  const entries: JsonValue[] = [];
  let spent = 0;
  try {
    for await (const entry of reader.getEntriesGenerator({
      decodeText: decodeZipEntryText,
    })) {
      assertArtifactReadActive(signal);
      if (entry.directory) continue;
      const header = entryHeader(entry);
      const refusal = zipEntryRefusal(header, spent, policy);
      if (refusal === undefined) spent += header.size;
      entries.push(
        refusal === undefined
          ? await readEntry(entry, header, signal, policy)
          : unreadZipEntry(header, refusal),
      );
    }
  } catch {
    assertArtifactReadActive(signal);
    return err(UNREADABLE_ZIP);
  } finally {
    await reader.close();
  }
  return ok(zipView(entries, directory.count));
};

/**
 * Every file entry's bytes, or why the archive was not read through.
 * A listing past `zip_entries` is a failure: the omitted files are not a
 * result that those files hold nothing.
 */
export const readZipMemberBytes = async (
  bytes: Uint8Array,
  options?: {
    readonly signal?: AbortSignal;
    readonly policy?: DesktopViewPolicy;
  },
): Promise<Result<readonly ZipMemberBytes[], string>> => {
  const policy = options?.policy ?? DESKTOP_VIEW_DEFAULTS;
  const signal = options?.signal;
  const opened = openListedZip(bytes, policy, true);
  if (opened === undefined) return err(UNREADABLE_ZIP);
  const members: ZipMemberBytes[] = [];
  let spent = 0;
  try {
    const { directory } = opened;
    if (directory.count > directory.records.length)
      return err(
        `lists ${String(directory.count)} files, and the scan reads ${String(policy.zip_entries)}`,
      );
    const coverage = directory.memberCoverage;
    if (coverage === undefined)
      return err(
        `lists ${String(directory.centralRecordCount)} central directory records, and the scan reads ${String(policy.zip_entries)}`,
      );
    if (coverage.zip64) return err(UNREADABLE_ZIP);
    const account = await accountZipMemberRegion(
      coverage.locals,
      opened.directory.start,
      (offset, length) =>
        Promise.resolve(
          bytes.subarray(offset, Math.min(bytes.length, offset + length)),
        ),
    );
    if (
      !listedMembersCover(
        bytes,
        coverage.locals,
        account,
        opened.directory.start,
      )
    )
      return err(UNREADABLE_ZIP);
    for await (const entry of opened.reader.getEntriesGenerator({
      decodeText: decodeZipEntryText,
    })) {
      assertArtifactReadActive(signal);
      if (!carriesMemberData(entry)) return err(UNREADABLE_ZIP);
      const read = await readMember(entry, spent, policy, signal);
      if (!read.ok) return err(read.error);
      spent += read.value.bytes.byteLength;
      members.push(read.value);
    }
  } catch {
    assertArtifactReadActive(signal);
    return err(UNREADABLE_ZIP);
  } finally {
    await opened.reader.close();
  }
  return ok(members);
};
