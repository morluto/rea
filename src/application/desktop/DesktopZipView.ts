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
  zipListingCoverage,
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
import { accountZipMemberRegion } from "../../domain/zip/zipMemberRegion.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { err, ok, type Result } from "../../domain/result.js";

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

const entryHeader = (entry: FileEntry): ZipEntryHeader => ({
  name: zipEntryPath(entry),
  size: entry.uncompressedSize,
  compressedSize: entry.compressedSize,
  method: entry.compressionMethod,
  encrypted: entry.encrypted,
});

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

const openListedZip = (
  bytes: Uint8Array,
  policy: DesktopViewPolicy,
  payloadDirectories = false,
) => {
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

export interface ZipMemberBytes {
  readonly name: string;
  readonly bytes: Uint8Array;
}

const carriesMemberData = (entry: Entry): entry is FileEntry =>
  "getData" in entry;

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
    const tail = {
      unaccountedBytes: 0,
      unaccountedRanges: 0,
      firstUnaccountedOffset: undefined,
    };
    if (zipListingCoverage(account, tail).status !== "complete")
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
