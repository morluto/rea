import { BinaryReader } from "../binaryContainer.js";
import {
  ZIP_CLASSIC_DIRECTORY_LIMITS,
  ZIP_EOCD_BYTES,
  ZIP_MAX_COMMENT_BYTES,
  ZIP64_END,
  ZIP64_LOCATOR,
  readZip64DirectoryRecord,
  readZip64Locator,
  zip64EndRecordOffsets,
  zip64EndUsesSingleVolume,
  zip64LocatorUsesSingleVolume,
  zipEndUsesSingleVolume,
  readZipEndOfCentralDirectory,
  type ZipEndOfCentralDirectory,
} from "../zipEndOfCentralDirectory.js";
import type { TruncatedExtent } from "../targetFailure.js";

interface ZipTailAccount {
  readonly unaccountedBytes: number;
  readonly unaccountedRanges: number;
  readonly firstUnaccountedOffset: number | undefined;
}

interface ZipTailFacts {
  readonly directoryOffset: number;
  readonly directoryLength: number;
  readonly recordCount: number;
  readonly commentLength: number;
  readonly fileSize: number;
  readonly recordsEnd: number;
  readonly signatureLength?: number;
  readonly appendedLength: number;
}

type ReadRange = (offset: number, length: number) => Promise<Uint8Array>;
type Interval = readonly [number, number];

export interface ZipTailBoundaries {
  readonly recordsEnd: number;
  readonly fileSize: number;
  readonly intervals: readonly Interval[];
  readonly commentShortfall?: TruncatedExtent;
}

const DIGITAL_SIGNATURE_HEADER_BYTES = 6;
const WINDOW_BYTES = 64 * 1024;
const ZIP64_RECORD_CACHE_ENTRIES = Math.floor(
  WINDOW_BYTES / ZIP64_LOCATOR.bytes,
);

interface Zip64Tail {
  readonly facts: ZipTailFacts;
  readonly read: ReadRange;
  readonly firstRecord: number;
  readonly endOffset: number;
  readonly classicShift: number | undefined;
  readonly needsZip64: boolean;
}

interface Zip64Pair {
  readonly record: Interval;
  readonly locator: Interval;
}

const readHeader = async (read: ReadRange, offset: number, length: number) => {
  const bytes = await read(offset, length);
  return bytes.length === length
    ? BinaryReader.fromView(bytes, true, "zip")
    : undefined;
};

async function* backwardHeaders(
  read: ReadRange,
  start: number,
  end: number,
  structure: { readonly bytes: number; readonly signature: number },
) {
  const signature = Buffer.alloc(4);
  signature.writeUInt32LE(structure.signature);
  for (let until = end; until - start >= structure.bytes;) {
    const from = Math.max(start, until - WINDOW_BYTES);
    const window = await readHeader(read, from, until - from);
    if (window === undefined) return;
    const { bytes } = window;
    for (let before = bytes.length - structure.bytes; before >= 0;) {
      const at = bytes.lastIndexOf(signature, before);
      if (at < 0) break;
      yield { window, at, offset: from + at };
      before = at - 1;
    }
    until = from + structure.bytes - 1;
  }
}

const readWideRecord = async (
  { read, endOffset, classicShift, facts }: Zip64Tail,
  at: number,
) => {
  const header = await readHeader(read, at, ZIP64_END.fixedBytes);
  if (header === undefined) return undefined;
  const record = readZip64DirectoryRecord(header, 0, endOffset - at);
  if (!record.ok) return undefined;
  const { value } = record;
  const { directoryOffset, recordCount, directoryLength, recordsEnd } = facts;
  if (
    !zip64EndUsesSingleVolume(value) ||
    value.entriesOnDisk !== BigInt(recordCount) ||
    value.totalEntries !== BigInt(recordCount) ||
    (value.directorySize !== BigInt(directoryLength) &&
      value.directorySize !== BigInt(recordsEnd - directoryOffset)) ||
    value.directoryOffset > BigInt(directoryOffset)
  )
    return undefined;
  const shift = BigInt(directoryOffset) - value.directoryOffset;
  if (classicShift !== undefined && BigInt(classicShift) !== shift)
    return undefined;
  return { end: at + value.end, declared: BigInt(at) - shift };
};

const readZip64Pair = async (
  tail: Zip64Tail,
): Promise<Zip64Pair | undefined> => {
  const { read, firstRecord, endOffset, classicShift, needsZip64 } = tail;
  const firstLocator = firstRecord + ZIP64_END.fixedBytes;
  const lastLocator = endOffset - ZIP64_LOCATOR.bytes;
  if (lastLocator < firstLocator) return undefined;
  const records = new Map<number, Awaited<ReturnType<typeof readWideRecord>>>();
  const pairAt = async (
    locatorAt: number,
    declared: bigint,
    at: number,
  ): Promise<Zip64Pair | undefined> => {
    if (at < firstRecord || at > locatorAt - ZIP64_END.fixedBytes)
      return undefined;
    if (!records.has(at)) {
      records.set(at, await readWideRecord(tail, at));
      if (records.size > ZIP64_RECORD_CACHE_ENTRIES)
        records.delete(records.keys().next().value!);
    }
    const record = records.get(at);
    if (
      record === undefined ||
      record.end > locatorAt ||
      record.declared !== declared
    )
      return undefined;
    return {
      record: [at, record.end],
      locator: [locatorAt, locatorAt + ZIP64_LOCATOR.bytes],
    };
  };
  const match = async (
    reader: BinaryReader,
    index: number,
    offset: number,
  ): Promise<Zip64Pair | undefined> => {
    const locator = readZip64Locator(reader, index);
    if (locator === undefined || !zip64LocatorUsesSingleVolume(locator))
      return undefined;
    const declared = locator.recordOffset;
    if (classicShift !== undefined) {
      const shifted = declared + BigInt(classicShift);
      return shifted > BigInt(offset)
        ? undefined
        : pairAt(offset, declared, Number(shifted));
    }
    for (const at of zip64EndRecordOffsets(declared, offset)) {
      const result = await pairAt(offset, declared, at);
      if (result !== undefined) return result;
    }
    if (offset !== lastLocator) return undefined;
    const start = Math.max(
      firstRecord,
      offset - ZIP64_END.fixedBytes - ZIP_MAX_COMMENT_BYTES,
    );
    for await (const { offset: at } of backwardHeaders(read, start, offset, {
      bytes: ZIP64_END.fixedBytes,
      signature: ZIP64_END.signature,
    })) {
      const result = await pairAt(offset, declared, at);
      if (result !== undefined) return result;
    }
    return undefined;
  };
  const adjacent = await readHeader(read, lastLocator, ZIP64_LOCATOR.bytes);
  if (adjacent === undefined) return undefined;
  const pair = await match(adjacent, 0, lastLocator);
  if (pair !== undefined || needsZip64) return pair;
  for await (const { window, at, offset } of backwardHeaders(
    read,
    firstLocator,
    endOffset - 1,
    ZIP64_LOCATOR,
  )) {
    const found = await match(window, at, offset);
    if (found !== undefined) return found;
  }
  return undefined;
};

const requiresZip64 = (
  end: ZipEndOfCentralDirectory,
  { recordCount, directoryLength, directoryOffset }: ZipTailFacts,
): boolean =>
  end.disk === 0xffff ||
  end.directoryDisk === 0xffff ||
  (end.entriesOnDisk === ZIP_CLASSIC_DIRECTORY_LIMITS.count &&
    recordCount !== ZIP_CLASSIC_DIRECTORY_LIMITS.count) ||
  (end.totalEntries === ZIP_CLASSIC_DIRECTORY_LIMITS.count &&
    recordCount !== ZIP_CLASSIC_DIRECTORY_LIMITS.count) ||
  (end.directorySize === ZIP_CLASSIC_DIRECTORY_LIMITS.size &&
    directoryLength !== ZIP_CLASSIC_DIRECTORY_LIMITS.size) ||
  (end.directoryOffset === ZIP_CLASSIC_DIRECTORY_LIMITS.offset &&
    directoryOffset !== ZIP_CLASSIC_DIRECTORY_LIMITS.offset);

const readSelectedEnd = async (facts: ZipTailFacts, read: ReadRange) => {
  const {
    directoryOffset,
    directoryLength,
    recordCount,
    commentLength,
    fileSize,
    recordsEnd,
    appendedLength,
  } = facts;
  if (
    ![
      directoryOffset,
      directoryLength,
      recordCount,
      commentLength,
      fileSize,
      recordsEnd,
      appendedLength,
    ].every((value) => Number.isSafeInteger(value) && value >= 0) ||
    directoryOffset > recordsEnd ||
    recordsEnd > fileSize - appendedLength - ZIP_EOCD_BYTES - commentLength ||
    commentLength > ZIP_MAX_COMMENT_BYTES
  )
    return undefined;
  const endOffset = fileSize - appendedLength - ZIP_EOCD_BYTES - commentLength;
  const header = await readHeader(read, endOffset, ZIP_EOCD_BYTES);
  if (header === undefined) return undefined;
  const end = readZipEndOfCentralDirectory(header, 0);
  if (
    end === undefined ||
    end.commentLength < commentLength ||
    (appendedLength > 0 && end.commentLength !== commentLength)
  )
    return undefined;
  const countMatches = (count: number): boolean =>
    count === recordCount ||
    count === ZIP_CLASSIC_DIRECTORY_LIMITS.count ||
    (recordCount >= 0x10000 && count === recordCount % 0x10000);
  if (
    !zipEndUsesSingleVolume(end, "zip64Classic") ||
    !countMatches(end.entriesOnDisk) ||
    !countMatches(end.totalEntries) ||
    (end.directorySize !== directoryLength &&
      end.directorySize !== recordsEnd - directoryOffset &&
      end.directorySize !== ZIP_CLASSIC_DIRECTORY_LIMITS.size)
  )
    return undefined;
  return { end, endOffset };
};

export const readZipTailBoundaries = async (
  facts: ZipTailFacts,
  read: ReadRange,
): Promise<ZipTailBoundaries | undefined> => {
  const selected = await readSelectedEnd(facts, read);
  if (selected === undefined) return undefined;
  const { end, endOffset } = selected;
  const {
    directoryOffset,
    recordsEnd,
    signatureLength,
    commentLength,
    fileSize,
  } = facts;
  const needsZip64 = requiresZip64(end, facts);
  const classicShift =
    needsZip64 || end.directoryOffset === ZIP_CLASSIC_DIRECTORY_LIMITS.offset
      ? undefined
      : directoryOffset - end.directoryOffset;

  const signatureEnd =
    signatureLength === undefined
      ? recordsEnd
      : recordsEnd + DIGITAL_SIGNATURE_HEADER_BYTES + signatureLength;
  if (signatureEnd > endOffset) return undefined;
  const pair = await readZip64Pair({
    facts,
    read,
    endOffset,
    classicShift,
    needsZip64,
    firstRecord: needsZip64 ? recordsEnd : signatureEnd,
  });
  if (needsZip64 && pair === undefined) return undefined;
  const intervals: Interval[] = [];
  if (
    signatureLength !== undefined &&
    signatureEnd <= (pair?.record[0] ?? endOffset)
  )
    intervals.push([recordsEnd, signatureEnd]);
  if (pair !== undefined) intervals.push(pair.record, pair.locator);
  intervals.push([endOffset, endOffset + ZIP_EOCD_BYTES + commentLength]);
  return {
    recordsEnd,
    fileSize,
    intervals,
    ...(end.commentLength > commentLength
      ? {
          commentShortfall: {
            availableBytes: commentLength,
            requiredBytes: end.commentLength,
          },
        }
      : {}),
  };
};

export const accountZipTailRegion = ({
  recordsEnd,
  fileSize,
  intervals,
}: ZipTailBoundaries): ZipTailAccount => {
  let unaccountedBytes = 0;
  let unaccountedRanges = 0;
  let firstUnaccountedOffset: number | undefined;
  let cursor = recordsEnd;
  const gap = (to: number) => {
    if (to <= cursor) return;
    firstUnaccountedOffset ??= cursor;
    unaccountedBytes += to - cursor;
    unaccountedRanges++;
  };
  for (const [from, to] of intervals) {
    gap(from);
    cursor = to;
  }
  gap(fileSize);
  return { unaccountedBytes, unaccountedRanges, firstUnaccountedOffset };
};
