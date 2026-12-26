import { BinaryReader } from "../binaryContainer.js";
import { ZIP_EXTRA_FIELD } from "./zipExtraFields.js";
import {
  ZIP_LOCAL_HEADER_BYTES,
  zipLocalDataOffset,
} from "./zipLocalHeader.js";
import {
  apkSigningPairEnd,
  APK_SIGNING_BLOCK_MAX_PAIRS,
} from "../apkSignature/apkSigningBlock.js";

export interface ZipLocalRecord {
  readonly rawFilename: Uint8Array;
  readonly offset: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly crc32: number | undefined;
  readonly zip64: boolean;
  readonly dataDescriptor: boolean;
}

export interface ZipMemberRegionAccount {
  readonly unaccountedBytes: number;
  readonly unaccountedRanges: number;
  readonly firstUnaccountedOffset: number | undefined;
  readonly unlocatedHeaders: number;
  readonly unverifiedExtents: number;
  readonly conflictingNames: number;
}

const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;
const DATA_DESCRIPTOR_FLAG = 0x8;
const ZIP64_SIZE_SENTINEL = 0xffffffff;
const APK_SIGNING_BLOCK_MAGIC = "APK Sig Block 42";
const APK_SIGNING_BLOCK_FOOTER_BYTES = 24;
const APK_SIGNING_BLOCK_ALIGNMENT_BYTES = 4096;
const READ_WINDOW_BYTES = 64 * 1024;

type ZipReadView = (
  offset: number,
  length: number,
) => BinaryReader | Promise<BinaryReader>;

const windowReader = (
  bytes: Uint8Array,
  offset: number,
  length: number,
): BinaryReader =>
  new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset + offset, length),
    true,
    "zip",
  );

// Compare the stored bytes before decoding or applying Unicode path extras.
const matchesLocalName = (
  header: BinaryReader,
  rawFilename: Uint8Array,
): boolean =>
  header.u16(26) === rawFilename.length &&
  header.bytes.subarray(ZIP_LOCAL_HEADER_BYTES).equals(rawFilename);

export const accountZipMemberRegion = async (
  records: readonly ZipLocalRecord[],
  directoryOffset: number,
  read: (offset: number, length: number) => Promise<Uint8Array>,
): Promise<ZipMemberRegionAccount> => {
  let window:
    | { readonly start: number; readonly bytes: Uint8Array }
    | undefined;
  const view: ZipReadView = (offset, length) => {
    if (
      window === undefined ||
      offset < window.start ||
      offset + length > window.start + window.bytes.length
    )
      return read(
        offset,
        Math.max(length, Math.min(READ_WINDOW_BYTES, directoryOffset - offset)),
      ).then((bytes) => {
        window = { start: offset, bytes };
        return windowReader(bytes, 0, length);
      });
    return windowReader(window.bytes, offset - window.start, length);
  };
  let unaccountedBytes = 0;
  let unaccountedRanges = 0;
  let firstUnaccountedOffset: number | undefined;
  let unlocatedHeaders = 0;
  let unverifiedExtents = 0;
  let conflictingNames = 0;
  let localSizeOffset: number | undefined;
  let localSize: bigint | undefined;
  let localExtraBytesRemaining = directoryOffset;
  const localExtra = async (offset: number, length: number) => {
    if (length > localExtraBytesRemaining) return undefined;
    localExtraBytesRemaining -= length;
    return view(offset, length);
  };
  const descriptorView = async (offset: number, length: number) =>
    new BinaryReader(Buffer.from(await read(offset, length)), true, "zip");
  let cursor = 0;
  let descriptor: ZipLocalRecord | undefined;
  const gap = async (end: number, signingBlockPadding = false) => {
    if (end < cursor) return;
    if (descriptor !== undefined) {
      const at = cursor;
      const bytes = await dataDescriptorBytes(
        descriptor,
        at,
        end,
        view,
        signingBlockPadding
          ? (bytes) => isSigningBlockPadding(at + bytes, end, view)
          : undefined,
      );
      if (bytes === 0) unverifiedExtents += 1;
      cursor += bytes;
    }
    descriptor = undefined;
    const size = end - cursor;
    if (size <= 0) return;
    if (signingBlockPadding && (await isSigningBlockPadding(cursor, end, view)))
      return;
    unaccountedBytes += size;
    unaccountedRanges += 1;
    firstUnaccountedOffset ??= cursor;
  };
  for (const record of [...records].sort((a, b) => a.offset - b.offset)) {
    if (record.offset + ZIP_LOCAL_HEADER_BYTES > directoryOffset) {
      unlocatedHeaders += 1;
      continue;
    }
    const observedHeader = view(
      record.offset,
      Math.min(
        ZIP_LOCAL_HEADER_BYTES + record.rawFilename.length,
        directoryOffset - record.offset,
      ),
    );
    const header =
      observedHeader instanceof BinaryReader
        ? observedHeader
        : await observedHeader;
    const dataOffset = zipLocalDataOffset(header, record.offset);
    if (dataOffset === undefined) {
      unlocatedHeaders += 1;
      continue;
    }
    const end = dataOffset + record.compressedSize;
    const deferred = (header.u16(6) & DATA_DESCRIPTOR_FLAG) !== 0;
    if (end > directoryOffset || deferred !== record.dataDescriptor) {
      unverifiedExtents += 1;
      continue;
    }
    // A name conflict does not invalidate the member's physical extent.
    if (!matchesLocalName(header, record.rawFilename)) conflictingNames += 1;
    if (!deferred) {
      // Records are sorted by offset; repeated references share one immutable
      // local header and must not repeatedly walk or charge its extra field.
      if (localSizeOffset !== record.offset) {
        const size = header.u32(18);
        localSize =
          size === ZIP64_SIZE_SENTINEL
            ? await localZip64CompressedSize(header, dataOffset, localExtra)
            : BigInt(size);
        localSizeOffset = record.offset;
      }
      if (localSize !== BigInt(record.compressedSize)) {
        unverifiedExtents += 1;
        continue;
      }
    }
    if (record.offset > cursor || descriptor !== undefined)
      await gap(record.offset);
    if (end > cursor) {
      if (descriptor !== undefined) unverifiedExtents += 1;
      cursor = end;
      descriptor = record.dataDescriptor ? record : undefined;
    } else if (
      deferred &&
      (await dataDescriptorBytes(
        record,
        end,
        directoryOffset,
        descriptorView,
      )) === 0
    )
      unverifiedExtents += 1;
  }
  const signingBlock = await apkSigningBlockStart(
    cursor,
    directoryOffset,
    view,
  );
  await gap(signingBlock, signingBlock !== directoryOffset);
  return {
    unaccountedBytes,
    unaccountedRanges,
    firstUnaccountedOffset,
    unlocatedHeaders,
    unverifiedExtents,
    conflictingNames,
  };
};

const localZip64CompressedSize = async (
  header: BinaryReader,
  dataOffset: number,
  view: (offset: number, length: number) => Promise<BinaryReader | undefined>,
): Promise<bigint | undefined> => {
  const length = header.u16(28);
  if (length === 0) return undefined;
  const extra = await view(dataOffset - length, length);
  if (extra === undefined) return undefined;
  let size64: bigint | undefined;
  for (let at = 0; at + 4 <= length;) {
    const bytes = extra.u16(at + 2);
    const next = at + 4 + bytes;
    if (extra.u16(at) === ZIP_EXTRA_FIELD.zip64) {
      const compressedAt =
        at + 4 + (header.u32(22) === ZIP64_SIZE_SENTINEL ? 8 : 0);
      size64 =
        next <= length && compressedAt + 8 <= next
          ? extra.word(compressedAt, 64)
          : undefined;
    }
    at = next;
  }
  return size64;
};

const dataDescriptorBytes = async (
  record: ZipLocalRecord,
  at: number,
  end: number,
  view: ZipReadView,
  accounts?: (bytes: number) => Promise<boolean>,
): Promise<number> => {
  const signed =
    end - at >= 16 && (await view(at, 4)).u32(0) === DATA_DESCRIPTOR_SIGNATURE;
  let first = 0;
  for (const wide of record.zip64 ? [true, false] : [false, true]) {
    const body = wide ? 20 : 12;
    for (const prefix of signed ? [4, 0] : [0]) {
      if (end - at < prefix + body) continue;
      const data = await view(at + prefix, body);
      const compressed = wide ? data.word(4, 64) : BigInt(data.u32(4));
      const uncompressed = wide ? data.word(12, 64) : BigInt(data.u32(8));
      if (
        (record.crc32 === undefined || data.u32(0) === record.crc32) &&
        compressed === BigInt(record.compressedSize) &&
        uncompressed === BigInt(record.uncompressedSize)
      ) {
        if (
          at + prefix + body === end ||
          (accounts !== undefined && (await accounts(prefix + body)))
        )
          return prefix + body;
        if (first === 0) first = prefix + body;
      }
    }
  }
  return first;
};

const LATIN1_DECODER = new TextDecoder("latin1");

const isSigningBlockPadding = async (
  start: number,
  end: number,
  view: ZipReadView,
): Promise<boolean> =>
  end - start < APK_SIGNING_BLOCK_ALIGNMENT_BYTES &&
  end % APK_SIGNING_BLOCK_ALIGNMENT_BYTES === 0 &&
  (await view(start, end - start))
    .range(0, end - start, "APK signing block padding")
    .every((byte) => byte === 0);

const apkSigningBlockStart = async (
  cursor: number,
  directoryOffset: number,
  view: ZipReadView,
): Promise<number> => {
  if (directoryOffset - cursor < APK_SIGNING_BLOCK_FOOTER_BYTES + 8)
    return directoryOffset;
  const footer = await view(
    directoryOffset - APK_SIGNING_BLOCK_FOOTER_BYTES,
    APK_SIGNING_BLOCK_FOOTER_BYTES,
  );
  const magic = LATIN1_DECODER.decode(
    footer.range(8, 16, "APK signing block magic"),
  );
  if (magic !== APK_SIGNING_BLOCK_MAGIC) return directoryOffset;
  const size = footer.word(0, 64);
  if (size < 24n) return directoryOffset;
  const start = BigInt(directoryOffset) - size - 8n;
  if (start < BigInt(cursor)) return directoryOffset;
  const header = await view(Number(start), 8);
  if (header.word(0, 64) !== size) return directoryOffset;
  let offset = Number(start) + 8;
  const pairsEnd = directoryOffset - APK_SIGNING_BLOCK_FOOTER_BYTES;
  let count = 0;
  while (offset < pairsEnd) {
    if (pairsEnd - offset < 8 || count++ >= APK_SIGNING_BLOCK_MAX_PAIRS)
      return directoryOffset;
    const length = (await view(offset, 8)).word(0, 64);
    const next = apkSigningPairEnd(length, offset, pairsEnd);
    if (next === undefined) return directoryOffset;
    offset = next;
  }
  return Number(start);
};
