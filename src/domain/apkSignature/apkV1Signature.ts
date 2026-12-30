import { boundedList } from "../boundedList.js";
import { BinaryReader } from "../binaryContainer.js";
import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { type Result, err, ok } from "../result.js";
import {
  ZIP_CENTRAL_HEADER,
  readZipCentralExtent,
} from "../zip/zipCentralHeader.js";
import {
  ZIP_LOCAL_HEADER_BYTES,
  ZIP_LOCAL_HEADER_SIGNATURE,
} from "../zip/zipLocalHeader.js";
import {
  canonicalNameHash,
  compareCanonicalNames,
  decodeZipName,
  isCanonicalZipName,
  sameZipName,
  type StoredZipName,
} from "./zipEntryName.js";
import {
  APK_V1_MANIFEST_PATH,
  APK_V1_META_INF_PREFIX,
  isV1SignatureBlockName,
  isV1SignatureFileName,
  isV1SignatureMetadataName,
  startsWithV1MetaInfPrefix,
  v1SignatureFileNameForBlock,
} from "./apkV1MetadataName.js";

export type ApkCentralDirectoryError =
  | {
      readonly kind: "malformed-central-directory";
      readonly offset: number;
      readonly detail: string;
    }
  | ParseFailureError<"limit">;

export const MAX_V1_SIGNATURE_ENTRIES = 4096;

export const MAX_V1_SIGNERS = 32;

const MAX_DUPLICATE_NAME_SAMPLE = 5;

export interface ApkV1Entry {
  readonly name: string;
  readonly rawName: Uint8Array;
  readonly flags: number;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

export interface ApkV1SignerEntry {
  readonly signatureFile: string;
  readonly block: ApkV1Entry;
  readonly duplicate: string | null;
}

export interface ApkV1Signature {
  readonly present: boolean;
  readonly hasManifest: boolean;
  readonly signatureFiles: readonly string[];
  readonly blockFiles: readonly string[];
  readonly signers: readonly ApkV1SignerEntry[];
}

export interface ApkDuplicateName {
  readonly name: string;
  readonly storedBytes: number;
}

export interface ApkDuplicateNameSample {
  readonly count: number;
  readonly sample: readonly ApkDuplicateName[];
}

export interface ApkDuplicateNames extends ApkDuplicateNameSample {
  readonly records: number;
  readonly apksigRecords: number;
  readonly unread: ApkDuplicateNameSample;
}

export interface ApkCentralDirectoryScan {
  readonly entries: readonly ApkV1Entry[];
  readonly duplicates: ApkDuplicateNames;
}

const compareStoredNames = (
  bytes: Uint8Array,
  starts: Uint32Array,
  lengths: Uint16Array,
  a: number,
  b: number,
): number => {
  const as = starts[a] ?? 0;
  const bs = starts[b] ?? 0;
  const al = lengths[a] ?? 0;
  const bl = lengths[b] ?? 0;
  for (let k = 0; k < Math.min(al, bl); k += 1) {
    const d = (bytes[as + k] ?? 0) - (bytes[bs + k] ?? 0);
    if (d !== 0) return d;
  }
  return al - bl;
};

export const duplicateNameKey = (hash: number, index: number): bigint =>
  (BigInt(hash >>> 0) << 32n) | BigInt(index >>> 0);

export const duplicateNameHash = (key: bigint): bigint => key >> 32n;

export const duplicateNameIndex = (key: bigint): number =>
  Number(key & 0xffff_ffffn);

const duplicateNames = (
  bytes: Uint8Array,
  starts: Uint32Array,
  lengths: Uint16Array,
  count: number,
  apksigRecords: number,
): ApkDuplicateNames => {
  const wellFormed = new Uint8Array(count);
  const keys = new BigUint64Array(count);
  for (let i = 0; i < count; i += 1) {
    const start = starts[i] ?? 0;
    const stop = start + (lengths[i] ?? 0);
    const canonical = isCanonicalZipName(bytes, start, stop);
    wellFormed[i] = canonical ? 1 : 0;
    const hash = canonicalNameHash(bytes, start, stop, canonical);
    keys[i] = duplicateNameKey(hash, i);
  }
  keys.sort();
  const stored = (i: number): StoredZipName => {
    const start = starts[i] ?? 0;
    return { bytes, start, stop: start + (lengths[i] ?? 0) };
  };
  const compare = (a: number, b: number): number =>
    wellFormed[a] === 1 && wellFormed[b] === 1
      ? compareStoredNames(bytes, starts, lengths, a, b)
      : compareCanonicalNames(stored(a), stored(b));
  const seen: number[] = [];
  const unread: number[] = [];
  for (let run = 0; run < count;) {
    const hash = duplicateNameHash(keys[run] ?? 0n);
    let stop = run + 1;
    while (stop < count && duplicateNameHash(keys[stop] ?? 0n) === hash)
      stop += 1;
    if (stop - run > 1) {
      const group = Array.from(
        keys.subarray(run, stop),
        duplicateNameIndex,
      ).sort((a, b) => compare(a, b) || a - b);
      let previousSame = false;
      for (let k = 1; k < group.length; k += 1) {
        const first = group[k - 1] ?? 0;
        const second = group[k] ?? 0;
        const same = compare(first, second) === 0;
        if (same && !previousSame)
          (second < apksigRecords ? seen : unread).push(first);
        previousSame = same;
      }
    }
    run = stop;
  }
  const sampled = (firsts: number[]): ApkDuplicateNameSample => {
    firsts.sort((a, b) => a - b);
    const { items, omitted } = boundedList(firsts, MAX_DUPLICATE_NAME_SAMPLE);
    return {
      count: items.length + omitted,
      sample: items.map((i) => {
        const start = starts[i] ?? 0;
        const storedBytes = lengths[i] ?? 0;
        return {
          name: decodeZipName(bytes.subarray(start, start + storedBytes)),
          storedBytes,
        };
      }),
    };
  };
  return {
    ...sampled(seen),
    records: count,
    apksigRecords: Math.min(apksigRecords, count),
    unread: sampled(unread),
  };
};

export const centralDirectoryV1SignatureEntries = (
  bytes: Uint8Array,
  centralDirectoryOffset: number,
  centralDirectorySize: number,
  totalEntries: number,
  apksigRecords: number = totalEntries,
  baseOffset = 0,
  maxEntries = MAX_V1_SIGNATURE_ENTRIES,
): Result<ApkCentralDirectoryScan, ApkCentralDirectoryError> => {
  const end = centralDirectoryOffset + centralDirectorySize;
  if (
    !Number.isSafeInteger(end) ||
    centralDirectoryOffset < 0 ||
    centralDirectorySize < 0 ||
    end > bytes.length
  )
    return err({
      kind: "malformed-central-directory",
      offset: baseOffset + centralDirectoryOffset,
      detail: "declared central-directory extent is outside the file",
    });
  const reader = BinaryReader.fromView(bytes, true, "zip");
  const capacity = Math.min(
    totalEntries,
    Math.max(
      0,
      Math.floor((end - centralDirectoryOffset) / ZIP_CENTRAL_HEADER.bytes),
    ),
  );
  const starts = new Uint32Array(capacity);
  const lengths = new Uint16Array(capacity);
  const entries: ApkV1Entry[] = [];
  let at = centralDirectoryOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    const extent = readZipCentralExtent(reader, at, end);
    if (!extent.ok) {
      const { kind, offset } = extent.error;
      const detail = {
        "fixed-fields": `central directory ends after ${String(i)} of ${String(totalEntries)} records`,
        signature: "central-directory record signature mismatch",
        name: "central-directory file name runs past the directory",
        "extra-or-comment":
          "central-directory extra field or comment runs past the directory",
      }[kind];
      return err({
        kind: "malformed-central-directory",
        offset: baseOffset + offset,
        detail,
      });
    }
    const { name: nameStart, extra, next } = extent.value;
    const nameLength = extra - nameStart;
    starts[i] = nameStart;
    lengths[i] = nameLength;
    if (startsWithV1MetaInfPrefix(bytes, nameStart, nameLength)) {
      const rawName = bytes.subarray(nameStart, nameStart + nameLength);
      const name = decodeZipName(rawName);
      if (isV1SignatureMetadataName(name)) {
        if (entries.length >= maxEntries)
          return err(
            decodeLimit(
              "apk-v1-central-directory",
              `The central directory holds more than ${String(maxEntries)} META-INF v1 signing entries.`,
              {
                name: "max_v1_signature_entries",
                maximum: maxEntries,
              },
              { offset: baseOffset + at },
            ),
          );
        entries.push({
          name,
          rawName,
          flags: reader.u16(at + 8),
          method: reader.u16(at + 10),
          crc32: reader.u32(at + 16),
          compressedSize: reader.u32(at + 20),
          uncompressedSize: reader.u32(at + 24),
          localHeaderOffset: reader.u32(
            at + ZIP_CENTRAL_HEADER.localHeaderOffset,
          ),
        });
      }
    }
    at = next;
  }
  if (at !== end)
    return err({
      kind: "malformed-central-directory",
      offset: baseOffset + at,
      detail: `${String(end - at)} bytes of the declared central directory remain after ${String(totalEntries)} records`,
    });
  return ok({
    entries,
    duplicates: duplicateNames(bytes, starts, lengths, capacity, apksigRecords),
  });
};

export const detectV1Signature = (
  entries: readonly ApkV1Entry[],
): ApkV1Signature => {
  const selected = entries.filter((entry) =>
    entry.name.startsWith(APK_V1_META_INF_PREFIX),
  );
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of selected)
    if (seen.has(name)) duplicates.add(name);
    else seen.add(name);
  const signatureFiles = selected
    .map((entry) => entry.name)
    .filter(isV1SignatureFileName);
  const blocks = selected.filter((entry) => isV1SignatureBlockName(entry.name));
  const sfNames = new Set(signatureFiles);
  const paired = new Set<string>();
  const signers = blocks.flatMap((block) => {
    const signatureFile = v1SignatureFileNameForBlock(block.name);
    if (!sfNames.has(signatureFile) || paired.has(block.name)) return [];
    paired.add(block.name);
    const duplicate =
      [block.name, signatureFile, APK_V1_MANIFEST_PATH].find((name) =>
        duplicates.has(name),
      ) ?? null;
    return [{ signatureFile, block, duplicate }];
  });
  return {
    present: signers.length > 0,
    hasManifest: selected.some((entry) => entry.name === APK_V1_MANIFEST_PATH),
    signatureFiles,
    blockFiles: blocks.map((block) => block.name),
    signers,
  };
};

const ZIP64_SENTINEL = 0xffffffff;
const FLAG_ENCRYPTED = 0x1;
const FLAG_DATA_DESCRIPTOR = 0x8;

export const centralDeclaresEncryption = (entry: ApkV1Entry): boolean =>
  (entry.flags & FLAG_ENCRYPTED) !== 0;

export type ApkLocalEntryError = { readonly detail: string };

export interface ApkLocalEntryHeader {
  readonly dataStart: number;
  readonly dataEnd: number;
  readonly declaresEncryption: boolean;
}

export const parseLocalEntryHeader = (
  localHeaderAndName: Uint8Array,
  entry: ApkV1Entry,
  entriesEnd: number,
  fileSize: number,
): Result<ApkLocalEntryHeader, ApkLocalEntryError> => {
  if (
    entry.compressedSize === ZIP64_SENTINEL ||
    entry.uncompressedSize === ZIP64_SENTINEL ||
    entry.localHeaderOffset === ZIP64_SENTINEL
  )
    return err({ detail: "Zip64 entry sizes are not read" });
  const at = entry.localHeaderOffset;
  const limit = Math.min(entriesEnd, fileSize);
  if (at + ZIP_LOCAL_HEADER_BYTES > limit)
    return err({
      detail: `local header at byte ${String(at)} is out of range`,
    });
  const reader = new BinaryReader(
    Buffer.from(
      localHeaderAndName.buffer,
      localHeaderAndName.byteOffset,
      localHeaderAndName.byteLength,
    ),
    true,
    "zip",
  );
  if (reader.u32(0) !== ZIP_LOCAL_HEADER_SIGNATURE)
    return err({
      detail: `local header signature mismatch at byte ${String(at)}`,
    });
  const method = reader.u16(8);
  if (method !== entry.method)
    return err({
      detail: `local header compression method ${String(method)} differs from the central directory's ${String(entry.method)}`,
    });
  const flags = reader.u16(6);
  const descriptor = (flags & FLAG_DATA_DESCRIPTOR) !== 0;
  if (descriptor !== ((entry.flags & FLAG_DATA_DESCRIPTOR) !== 0))
    return err({
      detail:
        "local header and central directory disagree on the data-descriptor flag",
    });
  if (!descriptor)
    for (const [field, offset, expected] of [
      ["CRC-32", 14, entry.crc32],
      ["compressed size", 18, entry.compressedSize],
      ["uncompressed size", 22, entry.uncompressedSize],
    ] as const) {
      const local = reader.u32(offset);
      if (local !== expected)
        return err({
          detail: `local header ${field} ${String(local)} differs from the central directory's ${String(expected)}`,
        });
    }
  const nameLength = reader.u16(26);
  const nameStart = at + ZIP_LOCAL_HEADER_BYTES;
  if (
    nameStart + nameLength > limit ||
    nameLength > entry.rawName.length ||
    !sameZipName(
      localHeaderAndName.subarray(
        ZIP_LOCAL_HEADER_BYTES,
        ZIP_LOCAL_HEADER_BYTES + nameLength,
      ),
      entry.rawName,
    )
  )
    return err({
      detail: "local header name differs from the central directory's",
    });
  const dataStart = nameStart + nameLength + reader.u16(28);
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > limit)
    return err({
      detail: `entry data at byte ${String(dataStart)} runs past the entries`,
    });
  return ok({
    dataStart,
    dataEnd,
    declaresEncryption: ((entry.flags | flags) & FLAG_ENCRYPTED) !== 0,
  });
};
