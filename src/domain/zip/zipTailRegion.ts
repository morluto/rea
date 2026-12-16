import { BinaryReader } from "../binaryContainer.js";
import {
  ZIP_CLASSIC_DIRECTORY_LIMITS,
  ZIP_EOCD_BYTES,
  ZIP_MAX_COMMENT_BYTES,
  ZIP64_END,
  ZIP64_LOCATOR,
  readZip64DirectoryRecord,
  readZip64Locator,
  zip64EndUsesSingleVolume,
  zip64LocatorUsesSingleVolume,
  zipEndUsesSingleVolume,
  type ZipEndOfCentralDirectory,
} from "../zipEndOfCentralDirectory.js";
import {
  ZIP_CENTRAL_HEADER,
  readZipCentralExtent,
} from "./zipCentralHeader.js";
import { ZIP_EXTRA_FIELD, lastZipExtraField } from "./zipExtraFields.js";

/** What the end-of-directory structures leave unexplained after the records. */
export interface ZipTailAccount {
  readonly unaccountedBytes: number;
  readonly unaccountedRanges: number;
  readonly firstUnaccountedOffset: number | undefined;
}

/** Directory facts the listing reader established, against which the tail is checked. */
export interface ZipTailFacts {
  readonly directoryOffset: number;
  readonly directoryLength: number;
  readonly recordCount: number;
  readonly commentLength: number;
  readonly fileSize: number;
  readonly firstLocalOffset?: number;
  readonly signatureLength?: number;
  readonly appendedLength?: number;
}

type ReadRange = (offset: number, length: number) => Promise<Uint8Array>;
type Interval = readonly [number, number];

const EOCD_SIGNATURE = 0x06054b50;
const DIGITAL_SIGNATURE = 0x05054b50;
const WINDOW_BYTES = 64 * 1024;
// Retain at most one scan window's worth of ZIP64 locator candidates.
const ZIP64_RECORD_CACHE_ENTRIES = Math.floor(
  WINDOW_BYTES / ZIP64_LOCATOR.bytes,
);

/**
 * Account for every byte after the central directory records: an optional
 * digital signature record, ZIP64 end record and locator, the classic end
 * record and its comment. Undefined when those structures cannot be
 * established consistently with the directory the listing came from.
 */
export const accountZipTailRegion = async (
  facts: ZipTailFacts,
  read: ReadRange,
): Promise<ZipTailAccount | undefined> => {
  const {
    directoryOffset,
    directoryLength,
    recordCount,
    commentLength,
    fileSize,
    firstLocalOffset,
    signatureLength,
    appendedLength,
  } = facts;
  if (
    ![
      directoryOffset,
      directoryLength,
      recordCount,
      commentLength,
      fileSize,
    ].every((value) => Number.isSafeInteger(value) && value >= 0) ||
    directoryOffset > fileSize ||
    commentLength > ZIP_MAX_COMMENT_BYTES
  )
    return undefined;
  const windows: { start: number; bytes: Uint8Array }[] = [];
  const view = async (
    offset: number,
    length: number,
    windowed = true,
  ): Promise<BinaryReader | undefined> => {
    if (offset < 0 || length < 0 || offset + length > fileSize)
      return undefined;
    let window = windows.find(
      (candidate) =>
        offset >= candidate.start &&
        offset + length <= candidate.start + candidate.bytes.length,
    );
    if (window === undefined) {
      window = {
        start: offset,
        bytes: await read(
          offset,
          windowed
            ? Math.max(length, Math.min(WINDOW_BYTES, fileSize - offset))
            : length,
        ),
      };
      windows.push(window);
      if (windows.length > 4) windows.shift();
    }
    const at = offset - window.start;
    if (at + length > window.bytes.length) return undefined;
    return BinaryReader.fromView(
      window.bytes.subarray(at, at + length),
      true,
      "zip",
    );
  };
  const chunks = new Map<number, Uint8Array>();
  const readChunks = async (start: number, length: number): Promise<Buffer> => {
    const parts: Uint8Array[] = [];
    for (let at = start; at < start + length;) {
      const aligned = Math.floor(at / WINDOW_BYTES) * WINDOW_BYTES;
      let chunk = chunks.get(aligned);
      if (chunk === undefined) {
        chunk = await read(aligned, Math.min(WINDOW_BYTES, fileSize - aligned));
        chunks.set(aligned, chunk);
        if (chunks.size > 8) chunks.delete(chunks.keys().next().value!);
      }
      const from = at - aligned;
      const take = Math.min(chunk.length - from, start + length - at);
      if (take <= 0) break;
      parts.push(chunk.subarray(from, from + take));
      at += take;
    }
    return Buffer.concat(parts);
  };
  let recordsEnd = directoryOffset;
  let declaredLocalOffset: number | undefined;
  for (let index = 0; index < recordCount; index += 1) {
    const header = await view(recordsEnd, ZIP_CENTRAL_HEADER.bytes);
    if (header === undefined) return undefined;
    const extent = readZipCentralExtent(header, 0, fileSize - recordsEnd);
    if (!extent.ok) return undefined;
    if (index === 0) {
      const declared = header.u32(ZIP_CENTRAL_HEADER.localHeaderOffset);
      if (declared !== ZIP_CLASSIC_DIRECTORY_LIMITS.offset)
        declaredLocalOffset = declared;
      else {
        const nameBytes = header.u16(ZIP_CENTRAL_HEADER.nameBytesOffset);
        const extraBytes = header.u16(ZIP_CENTRAL_HEADER.extraBytesOffset);
        const extra = await view(
          recordsEnd + ZIP_CENTRAL_HEADER.bytes + nameBytes,
          extraBytes,
          false,
        );
        const field =
          extra === undefined
            ? undefined
            : lastZipExtraField(extra, 0, extraBytes, ZIP_EXTRA_FIELD.zip64);
        if (field?.ok && field.value !== undefined) {
          const localAt =
            field.value.start +
            (header.u32(ZIP_CENTRAL_HEADER.uncompressedSizeOffset) ===
            ZIP_CLASSIC_DIRECTORY_LIMITS.offset
              ? 8
              : 0) +
            (header.u32(ZIP_CENTRAL_HEADER.compressedSizeOffset) ===
            ZIP_CLASSIC_DIRECTORY_LIMITS.offset
              ? 8
              : 0);
          if (localAt + 8 <= field.value.end) {
            const value = extra!.word(localAt, 64);
            if (value <= BigInt(Number.MAX_SAFE_INTEGER))
              declaredLocalOffset = Number(value);
          }
        }
      }
    }
    recordsEnd += extent.value.next;
  }
  const localShift =
    firstLocalOffset === undefined || declaredLocalOffset === undefined
      ? undefined
      : firstLocalOffset - declaredLocalOffset;

  const countMatches = (count: number): boolean =>
    count === recordCount ||
    count === ZIP_CLASSIC_DIRECTORY_LIMITS.count ||
    (recordCount >= 0x10000 && count === recordCount % 0x10000);
  const needsZip64 = (end: ZipEndOfCentralDirectory): boolean =>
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
  const endMatches = (
    end: ZipEndOfCentralDirectory,
    relaxed = false,
  ): boolean =>
    end.offset >= recordsEnd &&
    end.offset + ZIP_EOCD_BYTES + commentLength <= fileSize &&
    end.commentLength === commentLength &&
    zipEndUsesSingleVolume(end, "zip64Classic") &&
    countMatches(end.entriesOnDisk) &&
    countMatches(end.totalEntries) &&
    (end.directorySize === directoryLength ||
      (relaxed && end.directorySize === recordsEnd - directoryOffset) ||
      end.directorySize === ZIP_CLASSIC_DIRECTORY_LIMITS.size) &&
    (end.directoryOffset === ZIP_CLASSIC_DIRECTORY_LIMITS.offset ||
      needsZip64(end) ||
      relaxed ||
      (end.directoryOffset <= directoryOffset &&
        (relaxed ||
          localShift === undefined ||
          needsZip64(end) ||
          directoryOffset - end.directoryOffset === localShift)));
  const classicShift = (end: ZipEndOfCentralDirectory): number | undefined =>
    end.directoryOffset === ZIP_CLASSIC_DIRECTORY_LIMITS.offset
      ? undefined
      : directoryOffset - end.directoryOffset;

  const zip64RecordShift = async (
    at: number,
    total: number,
    end: ZipEndOfCentralDirectory,
  ): Promise<number | undefined> => {
    if (
      at < recordsEnd ||
      total < ZIP64_END.fixedBytes ||
      at + total > fileSize
    )
      return undefined;
    const header = await view(at, ZIP64_END.fixedBytes, false);
    if (header === undefined) return undefined;
    const record = readZip64DirectoryRecord(header, 0, total);
    if (!record.ok || record.value.end !== total) return undefined;
    const { value } = record;
    if (
      !zip64EndUsesSingleVolume(value) ||
      value.entriesOnDisk !== BigInt(recordCount) ||
      value.totalEntries !== BigInt(recordCount) ||
      (value.directorySize !== BigInt(directoryLength) &&
        value.directorySize !== BigInt(recordsEnd - directoryOffset)) ||
      value.directoryOffset > BigInt(directoryOffset)
    )
      return undefined;
    const shift = directoryOffset - Number(value.directoryOffset);
    return (classicShift(end) === undefined ||
      classicShift(end) === shift ||
      needsZip64(end)) &&
      (localShift === undefined || localShift === shift)
      ? shift
      : undefined;
  };
  const locatorMatches = async (
    at: number,
    recordStart: number,
    shift: number,
  ): Promise<boolean> => {
    const header = await view(at, ZIP64_LOCATOR.bytes, false);
    const locator =
      header === undefined ? undefined : readZip64Locator(header, 0);
    return (
      locator !== undefined &&
      zip64LocatorUsesSingleVolume(locator) &&
      locator.recordOffset + BigInt(shift) === BigInt(recordStart)
    );
  };

  const forwardStructures = async (
    end: ZipEndOfCentralDirectory | undefined,
  ): Promise<{
    signature: Interval | undefined;
    record: Interval | undefined;
    locator: Interval | undefined;
  }> => {
    const bound = end?.offset ?? fileSize;
    let cursor = recordsEnd;
    let signature: Interval | undefined;
    let record: Interval | undefined;
    let locator: Interval | undefined;
    const signatureView = await view(cursor, 6, false);
    if (
      signatureView !== undefined &&
      signatureView.u32(0) === DIGITAL_SIGNATURE
    ) {
      const total = 6 + signatureView.u16(4);
      if (cursor + total <= bound) signature = [cursor, cursor + total];
      cursor += total;
    }
    const recordView = await view(cursor, ZIP64_END.sizePrefixBytes, false);
    if (recordView !== undefined && recordView.u32(0) === ZIP64_END.signature) {
      const size = recordView.word(ZIP64_END.sizeOffset, 64);
      const total = ZIP64_END.sizePrefixBytes + Number(size);
      const shift =
        end === undefined ||
        size < BigInt(ZIP64_END.fixedBytes - ZIP64_END.sizePrefixBytes)
          ? undefined
          : await zip64RecordShift(cursor, total, end);
      if (shift !== undefined && cursor + total <= bound)
        record = [cursor, cursor + total];
      const recordStart = cursor;
      cursor += total;
      const locatorView = await view(cursor, ZIP64_LOCATOR.bytes, false);
      if (
        locatorView !== undefined &&
        readZip64Locator(locatorView, 0) !== undefined
      ) {
        if (
          record !== undefined &&
          shift !== undefined &&
          cursor + ZIP64_LOCATOR.bytes <= bound &&
          (await locatorMatches(cursor, recordStart, shift))
        )
          locator = [cursor, cursor + ZIP64_LOCATOR.bytes];
        cursor += ZIP64_LOCATOR.bytes;
      }
    }
    return { signature, record, locator };
  };

  const recordCache = new Map<
    string,
    { interval: Interval; shift: number } | undefined
  >();
  const backwardPair = async (
    end: ZipEndOfCentralDirectory,
    locatorAt = end.offset - ZIP64_LOCATOR.bytes,
    scan = true,
    knownLocator?: ReturnType<typeof readZip64Locator>,
  ): Promise<{ record: Interval; locator: Interval } | undefined> => {
    if (locatorAt < recordsEnd) return undefined;
    const header =
      knownLocator === undefined
        ? await view(locatorAt, ZIP64_LOCATOR.bytes, false)
        : undefined;
    const locator =
      knownLocator ??
      (header === undefined ? undefined : readZip64Locator(header, 0));
    if (locator === undefined || !zip64LocatorUsesSingleVolume(locator))
      return undefined;
    const validate = async (at: number): Promise<Interval | undefined> => {
      const key = `${String(at)}:${String(classicShift(end))}:${String(needsZip64(end))}`;
      if (!recordCache.has(key)) {
        const prefix = await view(at, ZIP64_END.sizePrefixBytes, false);
        const total =
          prefix === undefined || prefix.u32(0) !== ZIP64_END.signature
            ? undefined
            : ZIP64_END.sizePrefixBytes +
              Number(prefix.word(ZIP64_END.sizeOffset, 64));
        const shift =
          total === undefined
            ? undefined
            : await zip64RecordShift(at, total, end);
        recordCache.set(
          key,
          total === undefined || shift === undefined
            ? undefined
            : { interval: [at, at + total], shift },
        );
        if (recordCache.size > ZIP64_RECORD_CACHE_ENTRIES)
          recordCache.delete(recordCache.keys().next().value!);
      }
      const found = recordCache.get(key);
      return found !== undefined &&
        found.interval[1] <= locatorAt &&
        locator.recordOffset + BigInt(found.shift) === BigInt(at)
        ? found.interval
        : undefined;
    };
    const declared = locator.recordOffset;
    const knownShift = localShift ?? classicShift(end);
    const shifted = declared + BigInt(knownShift ?? 0);
    const candidates =
      knownShift === undefined
        ? [
            ...(shifted <= BigInt(locatorAt) ? [Number(shifted)] : []),
            locatorAt - ZIP64_END.fixedBytes,
          ]
        : [...(shifted <= BigInt(locatorAt) ? [Number(shifted)] : [])];
    for (const at of new Set(candidates)) {
      const record = await validate(at);
      if (record !== undefined)
        return {
          record,
          locator: [locatorAt, locatorAt + ZIP64_LOCATOR.bytes],
        };
    }
    if (!scan || knownShift !== undefined) return undefined;
    const windowStart = Math.max(
      recordsEnd,
      locatorAt - ZIP64_END.fixedBytes - ZIP_MAX_COMMENT_BYTES,
    );
    const bytes = await readChunks(windowStart, locatorAt - windowStart);
    const signature = Buffer.from([0x50, 0x4b, 0x06, 0x06]);
    for (
      let at = bytes.lastIndexOf(signature);
      at >= 0;
      at = at === 0 ? -1 : bytes.lastIndexOf(signature, at - 1)
    ) {
      const record = await validate(windowStart + at);
      if (record !== undefined)
        return {
          record,
          locator: [locatorAt, locatorAt + ZIP64_LOCATOR.bytes],
        };
    }
    return undefined;
  };

  const signatureStart = async (
    boundary: number,
  ): Promise<number | undefined> => {
    const windowStart = Math.max(
      recordsEnd,
      boundary - 6 - ZIP_MAX_COMMENT_BYTES,
    );
    if (boundary - windowStart < 6) return undefined;
    const bytes = await readChunks(windowStart, boundary - windowStart);
    const reader = BinaryReader.fromView(bytes, true, "zip");
    const matches = (at: number): boolean =>
      at + 6 <= bytes.length &&
      reader.u32(at) === DIGITAL_SIGNATURE &&
      at + 6 + reader.u16(at + 4) === bytes.length;
    if (windowStart === recordsEnd && matches(0)) return recordsEnd;
    const signature = Buffer.from([0x50, 0x4b, 0x05, 0x05]);
    for (
      let at = bytes.lastIndexOf(signature);
      at >= 0;
      at = at === 0 ? -1 : bytes.lastIndexOf(signature, at - 1)
    )
      if (matches(at)) return windowStart + at;
    return undefined;
  };

  const displacedPair = async (
    end: ZipEndOfCentralDirectory,
    from: number,
  ): Promise<{ record: Interval; locator: Interval } | undefined> => {
    const signature = Buffer.from([0x50, 0x4b, 0x06, 0x07]);
    for (let chunkEnd = end.offset; chunkEnd > from;) {
      const chunkStart = Math.max(from, chunkEnd - WINDOW_BYTES);
      const bytes = await readChunks(chunkStart, chunkEnd - chunkStart);
      const reader = BinaryReader.fromView(bytes, true, "zip");
      for (
        let at = bytes.lastIndexOf(signature);
        at >= 0;
        at = at === 0 ? -1 : bytes.lastIndexOf(signature, at - 1)
      ) {
        const locator = readZip64Locator(reader, at);
        if (locator === undefined || !zip64LocatorUsesSingleVolume(locator))
          continue;
        const pair = await backwardPair(end, chunkStart + at, false, locator);
        if (pair !== undefined) return pair;
      }
      if (chunkStart === from) break;
      chunkEnd = chunkStart + ZIP64_LOCATOR.bytes - 1;
    }
    return undefined;
  };

  const accountAt = async (
    end: ZipEndOfCentralDirectory,
    relaxed = false,
  ): Promise<ZipTailAccount | undefined> => {
    if (!endMatches(end, relaxed)) return undefined;
    const forward = await forwardStructures(end);
    let pair =
      (await backwardPair(end)) ??
      (needsZip64(end)
        ? undefined
        : forward.record !== undefined && forward.locator !== undefined
          ? { record: forward.record, locator: forward.locator }
          : await displacedPair(end, forward.record?.[1] ?? recordsEnd));
    if (needsZip64(end) && pair === undefined) return undefined;
    let signature = forward.signature;
    if (signature === undefined) {
      const boundary = pair?.record[0] ?? end.offset;
      const sigStart = await signatureStart(boundary);
      if (sigStart !== undefined) signature = [sigStart, boundary];
    }
    if (
      signature !== undefined &&
      (signatureLength === undefined ||
        signature[1] - signature[0] !== 6 + signatureLength)
    )
      signature = undefined;
    if (
      signature !== undefined &&
      pair !== undefined &&
      signature[1] > pair.record[0]
    ) {
      if (!needsZip64(end)) pair = undefined;
      else signature = undefined;
    }
    const intervals: Interval[] = [];
    if (signature !== undefined) intervals.push(signature);
    if (pair !== undefined) intervals.push(pair.record, pair.locator);
    intervals.push([end.offset, end.offset + ZIP_EOCD_BYTES + commentLength]);
    const ranges: Interval[] = [];
    let cursor = recordsEnd;
    for (const [from, to] of intervals.sort((a, b) => a[0] - b[0])) {
      if (from > cursor) ranges.push([cursor, from]);
      cursor = Math.max(cursor, to);
    }
    if (cursor < fileSize) ranges.push([cursor, fileSize]);
    return {
      unaccountedBytes: ranges.reduce(
        (sum, [from, to]) => sum + (to - from),
        0,
      ),
      unaccountedRanges: ranges.length,
      firstUnaccountedOffset: ranges[0]?.[0],
    };
  };

  const readEnd = async (
    offset: number,
  ): Promise<ZipEndOfCentralDirectory | undefined> => {
    const header = await view(offset, ZIP_EOCD_BYTES, false);
    if (header === undefined || header.u32(0) !== EOCD_SIGNATURE)
      return undefined;
    return {
      offset,
      disk: header.u16(4),
      directoryDisk: header.u16(6),
      entriesOnDisk: header.u16(8),
      totalEntries: header.u16(10),
      directorySize: header.u32(12),
      directoryOffset: header.u32(16),
      commentLength: header.u16(20),
    };
  };

  if (appendedLength !== undefined) {
    const selected = await readEnd(
      fileSize - appendedLength - ZIP_EOCD_BYTES - commentLength,
    );
    if (selected !== undefined) {
      const account = await accountAt(selected, true);
      if (account !== undefined) return account;
    }
  }
  const windowStart = Math.max(
    recordsEnd,
    fileSize - ZIP_MAX_COMMENT_BYTES - ZIP_EOCD_BYTES - commentLength,
  );
  const signature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  for (const relaxed of [false, true])
    for (let chunkEnd = fileSize; chunkEnd > windowStart;) {
      const chunkStart = Math.max(windowStart, chunkEnd - WINDOW_BYTES);
      const tail = await readChunks(chunkStart, chunkEnd - chunkStart);
      for (
        let at = tail.lastIndexOf(signature);
        at >= 0;
        at = at === 0 ? -1 : tail.lastIndexOf(signature, at - 1)
      ) {
        const end = await readEnd(chunkStart + at);
        if (end !== undefined && endMatches(end, relaxed)) {
          const account = await accountAt(end, relaxed);
          if (account !== undefined) return account;
        }
      }
      if (chunkStart === windowStart) break;
      chunkEnd = chunkStart + signature.length - 1;
    }
  return undefined;
};
