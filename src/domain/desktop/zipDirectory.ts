import { crc32 } from "node:zlib";

import { BinaryReader } from "../binaryContainer.js";
import type { ZipEndOfCentralDirectory } from "../zipEndOfCentralDirectory.js";
import {
  ZIP_CLASSIC_DIRECTORY_LIMITS,
  ZIP64_END,
  ZIP64_LOCATOR,
  ZIP_EOCD_BYTES,
  readZip64DirectoryRecord,
  readZip64Locator,
  zip64EndUsesSingleVolume,
  zip64LocatorUsesSingleVolume,
  zipEndOfCentralDirectoryCandidates,
  zipEndUsesSingleVolume,
} from "../zipEndOfCentralDirectory.js";
import { strictUtf8Decoder } from "../strictUtf8.js";
import { readZipCentralExtent } from "../zip/zipCentralHeader.js";
import { ZIP_EXTRA_FIELD, lastZipExtraField } from "../zip/zipExtraFields.js";

const UTF8_NAME = 0x800;
/** Aggregate central-record reads one candidate-resolution pass may spend. */
export const MAX_CANDIDATE_RECORDS = 1_048_576;
/** Aggregate central-record bytes one candidate-resolution pass may read. */
export const MAX_CANDIDATE_BYTES = 64 * 1024 * 1024;
const UNIX_TYPE = 0o170000;
const UNIX_DIRECTORY = 0o040000;
const MSDOS_DIRECTORY = 0x10;
const STRICT_UTF8 = strictUtf8Decoder("preserve");

/** An archive's central directory read a record at a time, bounded to the records it keeps. */
export interface ZipDirectory {
  /** Where the directory begins; the bytes before it hold the entries. */
  readonly start: number;
  /** The directory offset the end record declares, which readers compare with `start` to allow for prepended data. */
  readonly declaredOffset: number;
  /** The first file entries' records, as stored, in directory order. */
  readonly records: readonly Uint8Array[];
  /** File entries the directory lists, directories left out. */
  readonly count: number;
}

export const MAX_ZIP64_SEARCH_BYTES = 1_048_576;

/** One aggregate work and ambiguity state, shareable across candidates. */
export interface ZipResolutionBudget {
  remaining: number;
  bytesRemaining: number;
  exhausted: boolean;
  nameFailure: boolean;
  limitCause: "records" | "bytes" | null;
}

/** A fresh budget for one resolution pass. */
export const zipResolutionBudget = (): ZipResolutionBudget => ({
  remaining: MAX_CANDIDATE_RECORDS,
  bytesRemaining: MAX_CANDIDATE_BYTES,
  exhausted: false,
  nameFailure: false,
  limitCause: null,
});

/** Find a complete variable-length Zip64 end record ending at the locator. */
const findZip64Ends = (
  reader: BinaryReader,
  locatorOffset: number,
  budget: ZipResolutionBudget,
): { readonly offsets: number[]; readonly truncated: boolean } => {
  const lowest = Math.max(0, locatorOffset - MAX_ZIP64_SEARCH_BYTES);
  const found: number[] = [];
  for (let at = locatorOffset - ZIP64_END.fixedBytes; at >= lowest; at -= 1) {
    if (budget.bytesRemaining <= 0) {
      budget.exhausted = true;
      budget.limitCause ??= "bytes";
      break;
    }
    budget.bytesRemaining -= 1;
    if (reader.u32(at) !== ZIP64_END.signature) continue;
    const record = readZip64DirectoryRecord(reader, at, locatorOffset);
    if (record.ok && record.value.end === locatorOffset) found.push(at);
  }
  // Truncation means the window did not reach the archive start; whether any
  // decoy matched says nothing about coverage. A full-prefix scan is exact.
  return { offsets: found, truncated: lowest > 0 };
};

interface ResolvedLayout {
  readonly end: number;
  readonly size: number;
  readonly declaredOffset: number;
  readonly entries: bigint;
  readonly zip64: boolean;
  /** Declared or fixed-fallback probe, not a discovery-only frame. */
  readonly authoritative: boolean;
}

type CandidateLayouts =
  | {
      readonly ok: true;
      readonly layouts: readonly ResolvedLayout[];
      readonly truncated: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "damaged";
      readonly truncated: boolean;
    };

/**
 * Resolve one end record into the directory layouts it declares. A locator
 * enumerates every complete Zip64 end frame; each is returned for the caller
 * to validate against its directory before it can count toward ambiguity.
 */
const resolveCandidate = (
  reader: BinaryReader,
  eocd: ZipEndOfCentralDirectory,
  searchZip64: boolean,
  budget: ZipResolutionBudget,
): CandidateLayouts => {
  const end = eocd.offset;
  const { totalEntries, directorySize, directoryOffset } = eocd;
  const classic =
    zipEndUsesSingleVolume(eocd) && eocd.entriesOnDisk === totalEntries
      ? {
          end,
          size: directorySize,
          declaredOffset: directoryOffset,
          entries: BigInt(totalEntries),
        }
      : undefined;
  const locatorOffset = end - ZIP64_LOCATOR.bytes;
  // Like Python's zipfile, follow a locator whether or not the classic record defers to it.
  const locator = readZip64Locator(reader, locatorOffset);
  if (locator === undefined)
    return classic === undefined
      ? { ok: false, reason: "damaged", truncated: false }
      : {
          ok: true,
          layouts: [{ ...classic, zip64: false, authoritative: false }],
          truncated: false,
        };
  const declared = locator.recordOffset;
  const fallback = locatorOffset - ZIP64_END.fixedBytes;
  // The declared offset and the fixed-size fallback are both fatal primary
  // probes, as generated Python treats the first complete one; only the
  // locator-declared record is authoritative. A Set keeps probe deduplication
  // constant-time even when a crafted sector holds thousands of frames.
  const declaredProbe = declared <= BigInt(fallback) ? Number(declared) : -1;
  const primary = new Set<number>();
  if (declaredProbe >= 0) primary.add(declaredProbe);
  primary.add(fallback);
  const probes = new Set<number>(primary);
  let truncated = false;
  // A prepended archive's locator offset omits the prefix, and a variable
  // extensible sector moves the fixed fields; enumerate every complete record
  // so a decoy inside the sector cannot stand for the archive.
  if (searchZip64) {
    const discovery = findZip64Ends(reader, locatorOffset, budget);
    truncated = discovery.truncated;
    for (const at of discovery.offsets) probes.add(at);
  }
  const layouts: ResolvedLayout[] = [];
  let primaryInvalid = false;
  for (const at of probes) {
    const record = readZip64DirectoryRecord(reader, at, locatorOffset);
    if (!record.ok || record.value.end !== locatorOffset) continue;
    // A record-local decoy after a valid layout is skipped, not fatal: the
    // generated Python reader returns from the admitted probe immediately.
    // Before any admitted layout, the primary failure stands.
    if (
      !zipEndUsesSingleVolume(eocd, "zip64Classic") ||
      !zip64LocatorUsesSingleVolume(locator) ||
      !zip64EndUsesSingleVolume(record.value) ||
      record.value.entriesOnDisk !== record.value.totalEntries
    ) {
      if (primary.has(at)) {
        // The legacy reader stops on the first complete invalid primary
        // probe, as generated Python does, unless a valid layout was already
        // admitted; discovery defers so a real outer record can still win.
        if (!searchZip64 && layouts.length === 0)
          return { ok: false, reason: "damaged", truncated };
        primaryInvalid = true;
      }
      continue;
    }
    layouts.push({
      end: at,
      size: Number(record.value.directorySize),
      declaredOffset: Number(record.value.directoryOffset),
      entries: record.value.totalEntries,
      zip64: true,
      authoritative: at === declaredProbe,
    });
  }
  if (layouts.length > 0) return { ok: true, layouts, truncated };
  // In discovery mode an invalid primary probe is deferred until every
  // discovered frame is checked, so the real outer record can still win.
  if (primaryInvalid) return { ok: false, reason: "damaged", truncated };
  // Keep the classic values for a stray locator when the classic record is complete.
  const limits = ZIP_CLASSIC_DIRECTORY_LIMITS;
  const deferred =
    totalEntries === limits.count ||
    directorySize === limits.size ||
    directoryOffset === limits.offset;
  if (deferred || classic === undefined)
    return { ok: false, reason: "damaged", truncated };
  return {
    ok: true,
    layouts: [{ ...classic, zip64: false, authoritative: false }],
    truncated,
  };
};

/** Where one record's name and extra field lie in the archive, and its flags. */
interface RecordName {
  readonly name: number;
  readonly extra: number;
  readonly comment: number;
  readonly flags: number;
}

/** The usable last Unicode Path, or null when the extra block is malformed. */
const unicodePath = (
  reader: BinaryReader,
  { name, extra, comment, flags }: RecordName,
): Uint8Array | undefined | null => {
  // zip.js indexes extra fields by ID with Map.set: the last occurrence
  // replaces earlier ones, even when that last claim fails validation.
  const selected = lastZipExtraField(
    reader,
    extra,
    comment,
    ZIP_EXTRA_FIELD.unicodePath,
  );
  if (!selected.ok) return null;
  if (selected.value === undefined) return undefined;
  const { start, end } = selected.value;
  const { bytes } = reader;
  return end - start >= 5 &&
    bytes[start] === 1 &&
    (flags & UTF8_NAME) === 0 &&
    reader.u32(start + 1) === crc32(bytes.subarray(name, extra))
    ? bytes.subarray(start + 5, end)
    : undefined;
};

/**
 * Whether an entry's name, as REA decodes it, ends in a slash; undefined when
 * its extra block is malformed or its name must be UTF-8 and is not. A plain
 * CP437 name is judged by its last byte, so most records are read without allocating.
 */
const endsInSlash = (
  reader: BinaryReader,
  record: RecordName,
): boolean | "invalid-name" | "malformed-extra" => {
  const unicode =
    record.comment > record.extra ? unicodePath(reader, record) : undefined;
  if (unicode === null) return "malformed-extra";
  const { bytes } = reader;
  const utf8 =
    unicode ??
    ((record.flags & UTF8_NAME) === 0
      ? undefined
      : bytes.subarray(record.name, record.extra));
  if (utf8 === undefined)
    return record.extra > record.name && bytes[record.extra - 1] === 0x2f;
  try {
    return STRICT_UTF8.decode(utf8).endsWith("/");
  } catch {
    return "invalid-name";
  }
};

/**
 * Whether a central entry lives on this volume. A saturated disk start
 * resolves from the Zip64 extra only after the saturated size fields.
 */
const zip64DiskStart = (
  reader: BinaryReader,
  at: number,
  extraStart: number,
  extraEnd: number,
): number | undefined => {
  const diskStart = reader.u16(at + 34);
  if (diskStart !== 0xffff) return diskStart;
  const selected = lastZipExtraField(reader, extraStart, extraEnd, 0x00_01);
  if (!selected.ok || selected.value === undefined) return undefined;
  let fieldAt = selected.value.start;
  for (const offset of [24, 20, 42])
    if (reader.u32(at + offset) === 0xffff_ffff) fieldAt += 8;
  if (fieldAt + 4 > selected.value.end) return undefined;
  return reader.u32(fieldAt);
};

/** Read one resolved directory extent a record at a time. */
const scanAt = (
  reader: BinaryReader,
  bytes: Uint8Array,
  located: {
    readonly end: number;
    readonly size: number;
    readonly declaredOffset: number;
    readonly entries: bigint;
  },
  keep: number,
  budget: ZipResolutionBudget,
): ZipDirectory | undefined => {
  const start = located.end - located.size;
  if (start < 0 || located.declaredOffset > start) return undefined;
  const records: Uint8Array[] = [];
  let count = 0;
  let seen = 0;
  for (let at = start; at < located.end;) {
    if (budget.remaining <= 0) {
      budget.exhausted = true;
      budget.limitCause ??= "records";
      return undefined;
    }
    budget.remaining -= 1;
    const extent = readZipCentralExtent(reader, at, located.end);
    if (!extent.ok) return undefined;
    const { name, extra, comment, next } = extent.value;
    // A name or extra field can be tens of KiB; charge the record's bytes
    // before any extra-field interpretation, so repeated prefixes cannot
    // decode the same content and a crossing record is never examined.
    const cost = next - at;
    if (cost > budget.bytesRemaining) {
      budget.exhausted = true;
      budget.limitCause ??= "bytes";
      return undefined;
    }
    budget.bytesRemaining -= cost;
    // A central entry that declares another volume is not this directory.
    if (zip64DiskStart(reader, at, extra, comment) !== 0) return undefined;
    const slash = endsInSlash(reader, {
      name,
      extra,
      comment,
      flags: reader.u16(at + 8),
    });
    if (slash === "invalid-name") {
      budget.nameFailure = true;
      return undefined;
    }
    if (slash === "malformed-extra") return undefined;
    const external = reader.u32(at + 38);
    const directory =
      slash ||
      ((external >>> 16) & UNIX_TYPE) === UNIX_DIRECTORY ||
      (reader.u16(at + 4) >> 8 === 0 && (external & MSDOS_DIRECTORY) !== 0);
    if (!directory) {
      count += 1;
      if (records.length < keep) records.push(bytes.subarray(at, next));
    }
    seen += 1;
    at = next;
  }
  if (BigInt(seen) !== located.entries) return undefined;
  return { start, declaredOffset: located.declaredOffset, records, count };
};

/** Why the shared reader could not return one directory. */
export type ZipDirectoryFailure =
  | "ambiguous"
  | "byte-limit"
  | "limit"
  | "malformed"
  | "missing"
  | "name"
  | "zip64-search-limit";

export type ZipDirectoryScan =
  | { readonly ok: true; readonly directory: ZipDirectory }
  | { readonly ok: false; readonly reason: ZipDirectoryFailure };

/**
 * Resolve end records until one describes a complete directory. Each candidate
 * is admitted against its own declared extent, so a decoy inside a comment is
 * skipped; a Zip64 layout is more specific than a classic one and wins over
 * it, while two equally specific layouts are ambiguous.
 */
export const scanZipDirectoryResult = (
  bytes: Uint8Array,
  keep: number,
  budget: ZipResolutionBudget = zipResolutionBudget(),
): ZipDirectoryScan => {
  const reader = new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    true,
    "zip",
  );
  // Name failure is archive-local; only work counters and exhaustion span
  // archives when a caller shares the budget.
  budget.nameFailure = false;
  let found: ZipDirectory | undefined;
  let foundZip64 = false;
  let classicAmbiguous = false;
  let unresolvedCutoff = false;
  let zip64Ambiguous = false;
  let sawCandidate = false;
  // The caller may share one budget across several archives; it bounds the
  // aggregate reads, the name/extra bytes and the Zip64 discovery scan.
  type Verdict = "ambiguous" | "found" | "ignored";
  /** Admit one parsed layout into the archive-wide choice. */
  const consider = (layout: ResolvedLayout, parsed: ZipDirectory): Verdict => {
    if (found === undefined) {
      found = parsed;
      foundZip64 = layout.zip64;
      return "found";
    }
    // A Zip64 declaration is more specific than a classic decoy.
    if (layout.zip64 && !foundZip64) {
      found = parsed;
      foundZip64 = true;
      classicAmbiguous = false;
      return "found";
    }
    if (!layout.zip64 && foundZip64) return "ignored";
    if (layout.zip64 && foundZip64) return "ambiguous";
    // Two classic layouts: defer, because a later Zip64 layout wins.
    classicAmbiguous = true;
    return "ignored";
  };

  outer: for (const eocd of zipEndOfCentralDirectoryCandidates(reader.bytes)) {
    sawCandidate = true;
    // Probe the declared locator records first: a valid declared layout must
    // not lose its share of the budget to a discovery scan it does not need.
    const quick = resolveCandidate(reader, eocd, false, budget);
    const scanned = new Set<number>();
    let authoritativeParsed = false;
    if (quick.ok)
      for (const layout of quick.layouts) {
        scanned.add(layout.end);
        const parsed = scanAt(reader, bytes, layout, keep, budget);
        if (parsed === undefined) continue;
        if (layout.authoritative) {
          authoritativeParsed = true;
          if (consider(layout, parsed) === "ambiguous") {
            zip64Ambiguous = true;
            break outer;
          }
          // The locator selected this record; its sector frames cannot also
          // stand for the same candidate.
          break;
        }
        if (consider(layout, parsed) === "ambiguous") {
          zip64Ambiguous = true;
          break outer;
        }
      }
    if (!authoritativeParsed) {
      const full = resolveCandidate(reader, eocd, true, budget);
      if (!full.ok) {
        if (full.truncated) unresolvedCutoff = true;
        continue;
      }
      for (const layout of full.layouts) {
        if (scanned.has(layout.end)) continue;
        const parsed = scanAt(reader, bytes, layout, keep, budget);
        if (parsed === undefined) continue;
        if (layout.authoritative) {
          authoritativeParsed = true;
          if (consider(layout, parsed) === "ambiguous") {
            zip64Ambiguous = true;
            break outer;
          }
          break;
        }
        if (consider(layout, parsed) === "ambiguous") {
          zip64Ambiguous = true;
          if (full.truncated && !authoritativeParsed) unresolvedCutoff = true;
          break outer;
        }
      }
      if (full.truncated && !authoritativeParsed) unresolvedCutoff = true;
    }
  }
  // An exhausted budget may hide the real candidate behind a provisional
  // decoy, so refuse rather than report that decoy as the archive.
  if (budget.exhausted)
    return {
      ok: false,
      reason: budget.limitCause === "bytes" ? "byte-limit" : "limit",
    };
  if (zip64Ambiguous) return { ok: false, reason: "ambiguous" };
  // A truncated discovery cannot prove a search-discovered layout is the
  // archive's; report the bounded window instead of trusting the decoy. A
  // full-prefix scan (lowest 0) is not truncated and may use its result.
  // A truncated candidate without a locator-declared layout makes the whole
  // resolution provisional, even if another candidate produced a layout.
  if (unresolvedCutoff) return { ok: false, reason: "zip64-search-limit" };
  if (foundZip64 && found !== undefined) return { ok: true, directory: found };
  if (classicAmbiguous) return { ok: false, reason: "ambiguous" };
  if (found !== undefined) return { ok: true, directory: found };
  if (budget.nameFailure) return { ok: false, reason: "name" };
  return { ok: false, reason: sawCandidate ? "malformed" : "missing" };
};

/**
 * Read an archive's central directory a record at a time, keeping the first
 * `keep` file entries' records and counting the rest, so no more than those is
 * ever parsed into entries. Directories are told apart as zip.js tells them: a
 * final slash, a Unix directory mode, or the MS-DOS attribute. Undefined when
 * the directory cannot be found, is ambiguous, or a record in it is malformed.
 */
export const scanZipDirectory = (
  bytes: Uint8Array,
  keep: number,
): ZipDirectory | undefined => {
  const reader = new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    true,
    "zip",
  );
  const first = zipEndOfCentralDirectoryCandidates(reader.bytes).next();
  if (first.done === true) return undefined;
  const budget = {
    remaining: Number.MAX_SAFE_INTEGER,
    bytesRemaining: Number.MAX_SAFE_INTEGER,
    exhausted: false,
    nameFailure: false,
    limitCause: null,
  } satisfies ZipResolutionBudget;
  const resolved = resolveCandidate(reader, first.value, false, budget);
  if (!resolved.ok) return undefined;
  // Keep the legacy single-layout behavior the generated Python reader has:
  // the first structurally valid probe, without retrying later layouts.
  const layout = resolved.layouts[0];
  return layout === undefined
    ? undefined
    : scanAt(reader, bytes, layout, keep, budget);
};

/** The kept records and an end record for them alone, which follow the entries in the archive a reader is given. */
export const boundedDirectoryTail = (directory: ZipDirectory): Uint8Array => {
  const size = directory.records.reduce(
    (total, record) => total + record.length,
    0,
  );
  const {
    count: maxCount,
    size: maxSize,
    offset: maxOffset,
  } = ZIP_CLASSIC_DIRECTORY_LIMITS;
  const count = directory.records.length;
  // A declared offset past 32 bits cannot be right for a view-sized archive.
  const offset =
    directory.declaredOffset <= maxOffset
      ? directory.declaredOffset
      : directory.start;
  const wide = count >= maxCount || size >= maxSize || offset >= maxOffset;
  const wideBytes = wide ? ZIP64_END.fixedBytes + ZIP64_LOCATOR.bytes : 0;
  const tail = new Uint8Array(size + wideBytes + ZIP_EOCD_BYTES);
  let at = 0;
  for (const record of directory.records) {
    tail.set(record, at);
    at += record.length;
  }
  if (wide) {
    const record = new DataView(tail.buffer, size, ZIP64_END.fixedBytes);
    record.setUint32(0, ZIP64_END.signature, true);
    record.setBigUint64(
      ZIP64_END.sizeOffset,
      BigInt(ZIP64_END.fixedBytes - ZIP64_END.sizePrefixBytes),
      true,
    );
    record.setUint16(12, 45, true);
    record.setUint16(14, 45, true);
    record.setBigUint64(ZIP64_END.entriesOnDiskOffset, BigInt(count), true);
    record.setBigUint64(ZIP64_END.totalEntriesOffset, BigInt(count), true);
    record.setBigUint64(ZIP64_END.directorySizeOffset, BigInt(size), true);
    record.setBigUint64(ZIP64_END.directoryOffset, BigInt(offset), true);
    const locator = new DataView(
      tail.buffer,
      size + ZIP64_END.fixedBytes,
      ZIP64_LOCATOR.bytes,
    );
    locator.setUint32(0, ZIP64_LOCATOR.signature, true);
    locator.setBigUint64(
      ZIP64_LOCATOR.recordOffset,
      BigInt(offset) + BigInt(size),
      true,
    );
    locator.setUint32(ZIP64_LOCATOR.totalDisksOffset, 1, true);
  }
  const end = new DataView(tail.buffer, size + wideBytes, ZIP_EOCD_BYTES);
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, Math.min(count, maxCount), true);
  end.setUint16(10, Math.min(count, maxCount), true);
  end.setUint32(12, Math.min(size, maxSize), true);
  end.setUint32(16, Math.min(offset, maxOffset), true);
  return tail;
};
