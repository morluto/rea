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

export const NUITKA_TOC_MAX_DECOMPRESSED_BYTES = NUITKA_TOC_MAX_SIZE;

export interface NuitkaTocEntryFacts {
  readonly index: number;
  readonly sourceName: string;
  readonly sourceNameHex: string;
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
      readonly bodySize: number;
      readonly entryLayout: "toc-with-crc32" | "toc-without-crc32";
      readonly compression: "none" | "zstd";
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
      readonly status: "budget";
      readonly budget: NuitkaTocBudgetStop;
      readonly tocOffset: number;
      readonly tocSize: number;
    };

export type NuitkaTocBudgetStop =
  | "member_count"
  | "expanded_bytes"
  | "candidate_walk";

export interface NuitkaTocReadBudget {
  remainingBytes: number;
}

export interface NuitkaTocParseOptions {
  readonly maxEntries?: number;
  readonly expandedBytesRemaining?: number;
  readonly readBudget?: NuitkaTocReadBudget;
}

const TOC_BUDGET_PRIORITY: readonly NuitkaTocBudgetStop[] = [
  "candidate_walk",
  "member_count",
  "expanded_bytes",
];

interface TocEntryReading {
  readonly ok: true;
  readonly entries: readonly NuitkaTocEntryFacts[];
  readonly entryLayout: "toc-with-crc32" | "toc-without-crc32";
  readonly declaredTotal: number;
}

interface TocEntryFailure {
  readonly ok: false;
  readonly reason: string;
  readonly entryIndex: number | null;
  readonly offset: number | null;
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
