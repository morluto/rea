/**
 * Nuitka TOC entry-stream parser.
 *
 * The TOC is a sequence of 12-byte (`flags u32, size u64`) or 16-byte
 * (`flags u32, crc32 u32, size u64`) fixed fields followed by NUL names.
 * Only a *unique* reading is admitted: the parser tries both variants,
 * and a variant survives only when its cursor exactly exhausts the TOC
 * with the LAST flag on the final entry and the body accounting holds
 * (uncompressed: sum of declared sizes equals the accounted member bytes;
 * compressed: one zstd frame decompressing exactly to that total).
 * Compression has no explicit flag: sum match and a leading zstd frame
 * magic are candidates, and both matching at once is a compression
 * ambiguity (`unsupported`), never defaulted to `none`. Symlink entries
 * (flags bit 2) carry a link target instead of body bytes and consume
 * nothing from the body. Reserved flag bits, LAST placement violations
 * and names beyond 4096 characters are format failures; `toc_size`
 * beyond the 256 MiB fixed ceiling is a non-raisable limit.
 */
import { zstdDecompressSync } from "node:zlib";

import { errorMessage } from "../../kernel/errorMessage.js";

import { BinaryReader } from "../binaryContainer.js";
import { decodeNuitkaName } from "./NuitkaNameCodec.js";
import type { NuitkaPayloadHeaderFacts } from "./NuitkaPayloadHeaderParser.js";
import {
  NUITKA_TOC_FLAG_EXECUTABLE,
  NUITKA_TOC_FLAG_LAST,
  NUITKA_TOC_FLAG_SYMLINK,
  NUITKA_TOC_FLAGS_MASK,
  NUITKA_TOC_MAX_SIZE,
  NUITKA_U32_SIZE,
  NUITKA_U64_SIZE,
  NUITKA_ZSTD_FRAME_MAGIC,
} from "./NuitkaWireFormat.js";

/** Fixed allowance: one zstd body frame decompresses to at most 256 MiB
 * of member bytes; larger outputs are rejected. */
export const NUITKA_TOC_MAX_DECOMPRESSED_BYTES = NUITKA_TOC_MAX_SIZE;

export interface NuitkaTocEntryFacts {
  readonly index: number;
  readonly sourceName: string;
  /** Reversible hex of the source name bytes including the NUL. */
  readonly sourceNameHex: string;
  /** Raw TOC u32 flags field (member metadata `flags`). */
  readonly flags: number;
  readonly executable: boolean;
  readonly symlink: boolean;
  readonly linkTarget: string | null;
  readonly linkTargetHex: string | null;
  readonly declaredSize: number | null;
  readonly crc32: number | null;
  readonly contentOffset: number | null;
}

export type NuitkaTocParseResult =
  | {
      readonly status: "parsed";
      readonly entries: readonly NuitkaTocEntryFacts[];
      readonly tocOffset: number;
      readonly tocSize: number;
      readonly bodyOffset: number;
      /** Member bytes the body accounts for: the uncompressed total, and
       * for a compressed body the decompressed frame length (body
       * accounting); the raw `body_size` header field is the stored
       * span starting at `bodyOffset`. */
      readonly bodySize: number;
      readonly entryLayout: "toc-with-crc32" | "toc-without-crc32";
      readonly compression: "none" | "zstd";
      /** Head bytes before the TOC (16 release, 24 with `KAYKAY!`). */
      readonly headerByteLength: number;
    }
  | {
      readonly status: "unsupported";
      readonly reason: string;
      readonly candidates: readonly string[];
    }
  | {
      readonly status: "format";
      readonly reason: string;
      readonly entryIndex: number | null;
      readonly offset: number | null;
    }
  | {
      readonly status: "truncated";
      readonly reason: string;
      readonly offset: number;
    }
  | {
      readonly status: "limit";
      readonly tocSize: number;
      readonly canIncrease: false;
    }
  | {
      /** A caller allowance stopped a reading before it was decided, so the
       * bytes support no verdict; raising that limit is the only recovery. */
      readonly status: "budget";
      readonly budget: NuitkaTocBudgetStop;
      readonly tocOffset: number;
      readonly tocSize: number;
    };

export type NuitkaTocBudgetStop =
  | "member_count"
  | "expanded_bytes"
  | "candidate_walk";

/** Shared work allowance for TOC admission. A rejected candidate spends from
 * it too, so repeated TOC-shaped sites cannot make carrier recognition
 * quadratic; an exhausted allowance leaves the reading undecided. */
export interface NuitkaTocReadBudget {
  remainingBytes: number;
}

/** Caller allowances for TOC parsing. All are optional and bound work before
 * it is done: a record beyond `maxEntries` is not read, a compressed body
 * longer than `expandedBytesRemaining` is never materialized, and record
 * walks stop when `readBudget` is spent. */
export interface NuitkaTocParseOptions {
  readonly maxEntries?: number;
  readonly expandedBytesRemaining?: number;
  readonly readBudget?: NuitkaTocReadBudget;
}

/** The budget stop reported when the two entry layouts disagree: a spent
 * shared allowance outranks a single reading's own limits because the other
 * layout cannot be decided without more work. */
const TOC_BUDGET_PRIORITY: readonly NuitkaTocBudgetStop[] = [
  "candidate_walk",
  "member_count",
  "expanded_bytes",
];

interface TocEntryReading {
  readonly ok: true;
  readonly entries: readonly NuitkaTocEntryFacts[];
  readonly entryLayout: "toc-with-crc32" | "toc-without-crc32";
  /** Sum of declared sizes over non-symlink entries. */
  readonly declaredTotal: number;
}

interface TocEntryFailure {
  readonly ok: false;
  readonly reason: string;
  readonly entryIndex: number | null;
  readonly offset: number | null;
  /** Set when an allowance, not the bytes, ended the reading. */
  readonly budgetStop?: "member_count" | "candidate_walk";
}

const fail = (
  entryIndex: number | null,
  offset: number | null,
  reason: string,
  budgetStop?: "member_count" | "candidate_walk",
): TocEntryFailure => ({
  ok: false,
  entryIndex,
  offset,
  reason,
  ...(budgetStop === undefined ? {} : { budgetStop }),
});

/** Reads the NUL-terminated name (or link target) starting at `start`,
 * bounded by the TOC end; rejects empty names and over-limit spellings. The
 * scan itself spends from the shared allowance so a rejected candidate's
 * name search cannot be free. */
const readNulName = (
  payload: Buffer,
  start: number,
  tocEnd: number,
  entryIndex: number,
  label: string,
  spend: (bytes: number) => void,
):
  | { ok: true; name: string; hex: string; cursorAfter: number }
  | TocEntryFailure => {
  const nul = payload.subarray(start, tocEnd).indexOf(0);
  spend(nul === -1 ? tocEnd - start : nul + 1);
  if (nul === -1)
    return fail(
      entryIndex,
      start,
      `${label} is not NUL-terminated within the TOC`,
    );
  const nulAt = start + nul;
  if (nulAt === start) return fail(entryIndex, start, `${label} is empty`);
  try {
    const decoded = decodeNuitkaName(
      payload.subarray(start, nulAt + 1),
      "posix",
    );
    return {
      ok: true,
      name: decoded.name,
      hex: decoded.hex,
      cursorAfter: nulAt + 1,
    };
  } catch (error) {
    return fail(
      entryIndex,
      start,
      `${label} is invalid (${errorMessage(error)})`,
    );
  }
};

const NUITKA_TOC_WALK_BUDGET_EXCEEDED = Symbol(
  "nuitka toc walk budget exceeded",
);

const readTocEntries = (
  payload: Buffer,
  span: { readonly start: number; readonly end: number },
  withCrc: boolean,
  maxEntries: number | undefined,
  readBudget?: NuitkaTocReadBudget,
): TocEntryReading | TocEntryFailure => {
  const { start: tocStart, end: tocEnd } = span;
  const reader = new BinaryReader(payload, true, "nuitka TOC");
  const entries: NuitkaTocEntryFacts[] = [];
  let cursor = tocStart;
  let entryIndex = 0;
  let seenLast = false;
  let lastFlaggedIndex = -1;
  let declaredTotal = 0;
  const spend = (bytes: number): void => {
    if (readBudget === undefined) return;
    if (bytes > readBudget.remainingBytes) {
      readBudget.remainingBytes = 0;
      throw NUITKA_TOC_WALK_BUDGET_EXCEEDED;
    }
    readBudget.remainingBytes -= bytes;
  };
  try {
    while (cursor < tocEnd) {
      if (seenLast)
        return fail(
          lastFlaggedIndex,
          cursor,
          "entry follows the LAST-flagged entry",
        );
      // The allowance binds before the record is read: a TOC with more members
      // than the caller admits stays undecided instead of being projected.
      if (maxEntries !== undefined && entries.length >= maxEntries)
        return fail(
          entryIndex,
          cursor,
          `member record ${entryIndex} is beyond the admitted member count ${maxEntries}`,
          "member_count",
        );
      if (cursor + NUITKA_U32_SIZE + NUITKA_U64_SIZE > tocEnd)
        return fail(entryIndex, cursor, "entry fixed fields are truncated");
      const flags = reader.u32(cursor);
      if ((flags & ~NUITKA_TOC_FLAGS_MASK) !== 0)
        return fail(
          entryIndex,
          cursor,
          `entry flags have reserved bits set (0x${flags.toString(16)})`,
        );
      const symlink = (flags & NUITKA_TOC_FLAG_SYMLINK) !== 0;
      const crcOffset = cursor + NUITKA_U32_SIZE;
      // The CRC field exists only for regular entries in the caching
      // layout; symlink entries skip it (fixture/upstream record shape).
      const sizeOffset =
        crcOffset + (withCrc && !symlink ? NUITKA_U32_SIZE : 0);
      if (sizeOffset + NUITKA_U64_SIZE > tocEnd)
        return fail(entryIndex, cursor, "entry fixed fields are truncated");
      spend(sizeOffset + NUITKA_U64_SIZE - cursor);
      const size = reader.word(sizeOffset, 64);
      if (size > BigInt(Number.MAX_SAFE_INTEGER))
        return fail(
          entryIndex,
          sizeOffset,
          "entry size exceeds the supported range",
        );
      let cursorAfter = sizeOffset + NUITKA_U64_SIZE;
      const name = readNulName(
        payload,
        cursorAfter,
        tocEnd,
        entryIndex,
        "entry name",
        spend,
      );
      if (!name.ok) return name;
      cursorAfter = name.cursorAfter;
      let crc32: number | null = null;
      if (symlink) {
        const target = readNulName(
          payload,
          cursorAfter,
          tocEnd,
          entryIndex,
          "link target",
          spend,
        );
        if (!target.ok) return target;
        cursorAfter = target.cursorAfter;
        entries.push({
          index: entryIndex,
          sourceName: name.name,
          sourceNameHex: name.hex,
          flags,
          executable: (flags & NUITKA_TOC_FLAG_EXECUTABLE) !== 0,
          symlink: true,
          linkTarget: target.name,
          linkTargetHex: target.hex,
          declaredSize: null,
          crc32: null,
          contentOffset: null,
        });
      } else {
        if (withCrc) crc32 = reader.u32(crcOffset);
        const declaredSize = Number(size);
        entries.push({
          index: entryIndex,
          sourceName: name.name,
          sourceNameHex: name.hex,
          flags,
          executable: (flags & NUITKA_TOC_FLAG_EXECUTABLE) !== 0,
          symlink: false,
          linkTarget: null,
          linkTargetHex: null,
          declaredSize,
          crc32,
          contentOffset: tocEnd + declaredTotal,
        });
        declaredTotal += declaredSize;
      }
      if (flags & NUITKA_TOC_FLAG_LAST) {
        seenLast = true;
        lastFlaggedIndex = entryIndex;
      }
      cursor = cursorAfter;
      entryIndex += 1;
    }
  } catch (error) {
    if (error === NUITKA_TOC_WALK_BUDGET_EXCEEDED)
      return fail(
        entryIndex,
        cursor,
        "the shared candidate-walk allowance is exhausted",
        "candidate_walk",
      );
    throw error;
  }
  if (!seenLast)
    return fail(
      entries.length,
      cursor,
      "TOC ends without the LAST flag on the final entry",
    );
  return {
    ok: true,
    entries,
    entryLayout: withCrc ? "toc-with-crc32" : "toc-without-crc32",
    declaredTotal,
  };
};

/** The zstd reading of a stored body. `candidate` only says the body opens
 * with a zstd frame magic; `holds` says the frame decompresses to exactly the
 * declared member total. That output size is known before anything
 * materializes: a body beyond the caller's remaining allowance is never
 * inflated and is reported as `beyondAllowance` instead. */
const zstdBodyReading = (
  storedBody: Buffer,
  declaredTotal: number,
  allowance: number | undefined,
): {
  readonly candidate: boolean;
  readonly holds: boolean;
  readonly beyondAllowance: boolean;
} => {
  const noFrame = { candidate: false, holds: false, beyondAllowance: false };
  if (
    !storedBody
      .subarray(0, NUITKA_ZSTD_FRAME_MAGIC.length)
      .equals(NUITKA_ZSTD_FRAME_MAGIC)
  )
    return noFrame;
  if (allowance !== undefined && declaredTotal > allowance)
    return { candidate: true, holds: false, beyondAllowance: true };
  try {
    // The ceiling binds the inflate itself: a body beyond it is not a
    // candidate and never materializes first.
    const decompressed = zstdDecompressSync(storedBody, {
      maxOutputLength: Math.min(
        NUITKA_TOC_MAX_DECOMPRESSED_BYTES,
        declaredTotal + 1,
      ),
    });
    return {
      candidate: true,
      holds: decompressed.length === declaredTotal,
      beyondAllowance: false,
    };
  } catch {
    return { candidate: true, holds: false, beyondAllowance: false };
  }
};

export const parseNuitkaToc = (
  payload: Buffer,
  header: NuitkaPayloadHeaderFacts,
  options: NuitkaTocParseOptions = {},
): NuitkaTocParseResult => {
  if (header.tocSize > NUITKA_TOC_MAX_SIZE)
    return { status: "limit", tocSize: header.tocSize, canIncrease: false };
  const tocOffset = header.headerByteLength;
  const tocEnd = tocOffset + header.tocSize;
  if (header.tocSize === 0)
    return {
      status: "format",
      reason: "an empty TOC is not a Nuitka payload",
      entryIndex: null,
      offset: tocOffset,
    };
  if (tocEnd > payload.length)
    return {
      status: "truncated",
      reason: `declared TOC range extends to ${tocEnd}, past the payload end (${payload.length})`,
      offset: tocOffset,
    };
  const bodyOffset = tocEnd;
  const storedBodySpan = payload.length - bodyOffset;
  const storedBodyValid = storedBodySpan >= header.bodySize;
  const storedBody = storedBodyValid
    ? payload.subarray(bodyOffset, bodyOffset + header.bodySize)
    : null;

  const accepted: {
    reading: TocEntryReading;
    compression: "none" | "zstd";
  }[] = [];
  const failures: TocEntryFailure[] = [];
  const budgetStops: NuitkaTocBudgetStop[] = [];

  for (const withCrc of [false, true]) {
    const reading = readTocEntries(
      payload,
      { start: tocOffset, end: tocEnd },
      withCrc,
      options.maxEntries,
      options.readBudget,
    );
    if (!reading.ok) {
      failures.push(reading);
      if (reading.budgetStop !== undefined)
        budgetStops.push(reading.budgetStop);
      continue;
    }
    const noneHolds =
      reading.declaredTotal === header.bodySize && storedBodyValid;
    // Compression candidates are structural: a
    // declared-total match nominates `none` and a leading zstd frame
    // magic nominates `zstd`, independent of decompression accounting.
    const zstd =
      storedBody === null
        ? { candidate: false, holds: false, beyondAllowance: false }
        : zstdBodyReading(
            storedBody,
            reading.declaredTotal,
            options.expandedBytesRemaining,
          );
    if (zstd.beyondAllowance) budgetStops.push("expanded_bytes");
    if (noneHolds && zstd.candidate)
      return {
        status: "unsupported",
        reason:
          "the body is compression-ambiguous: it both matches the declared member total and starts with a zstd frame magic",
        candidates: ["none", "zstd"],
      };
    if (noneHolds) accepted.push({ reading, compression: "none" });
    if (zstd.holds) accepted.push({ reading, compression: "zstd" });
  }

  if (accepted.length === 1) {
    const { reading, compression } = accepted[0]!;
    return {
      status: "parsed",
      entries: reading.entries,
      tocOffset,
      tocSize: header.tocSize,
      bodyOffset,
      bodySize: reading.declaredTotal,
      entryLayout: reading.entryLayout,
      compression,
      headerByteLength: header.headerByteLength,
    };
  }
  if (accepted.length > 1)
    return {
      status: "unsupported",
      reason:
        "both TOC entry variants can exhaust the TOC with body accounting; no unique entry layout exists",
      candidates: accepted.map((item) => item.reading.entryLayout),
    };
  const deepest = failures.reduce<TocEntryFailure | undefined>(
    (deepest, failure) =>
      deepest === undefined || (failure.offset ?? 0) > (deepest.offset ?? 0)
        ? failure
        : deepest,
    undefined,
  );
  // A budget stop leaves its reading undecided, so it outranks the format
  // failure of the other layout: raising the limit is the recovery, never a
  // verdict the bytes did not support. When both layouts stop at different
  // allowances, the fixed priority keeps the report independent of layout
  // order: a spent shared walk hides every other verdict.
  const budgetStop = TOC_BUDGET_PRIORITY.find((stop) =>
    budgetStops.includes(stop),
  );
  if (budgetStop !== undefined)
    return {
      status: "budget",
      budget: budgetStop,
      tocOffset,
      tocSize: header.tocSize,
    };
  if (deepest === undefined)
    return {
      status: "format",
      reason: `neither entry layout accounts for the declared body size ${header.bodySize}`,
      entryIndex: null,
      offset: bodyOffset,
    };
  return {
    status: "format",
    reason: deepest.reason,
    entryIndex: deepest.entryIndex,
    offset: deepest.offset,
  };
};
