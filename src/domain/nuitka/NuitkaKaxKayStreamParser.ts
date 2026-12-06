/**
 * Nuitka KAX/KAY member stream parser.
 *
 * Two modes share one record reader:
 * - `parseKaxKayStream` (reader load phase): parses the complete stream to
 *   its terminator and determines the CRC field presence uniquely by the
 *   CRC evidence grading — the with-CRC reading wins only when every
 *   declared CRC matches the content; otherwise the without-CRC reading
 *   wins when structurally complete; otherwise a structurally complete
 *   but inconsistent with-CRC reading is an integrity failure and is never
 *   downgraded.
 * - `probeKaxKayStreamFirstRecord` (identification phase): reads only the
 *   first member record under both CRC layouts, returning candidates with
 *   `checksumLayout: "unknown"` when both readings are self-consistent
 * instead of `unsupported`.
 *
 * KAX streams are plaintext; KAY streams are either one global zstd frame
 * (decompressed stream is self-closing: only zero padding may follow the
 * terminator in closed carriers) or per-entry independent frames consumed
 * exactly via the u32 archive_size field. CRC field value 0 means
 * "not declared" — the producer writes `crc32 or 1`.
 */
import { crc32, createZstdDecompress, zstdDecompressSync } from "node:zlib";

import { errorMessage } from "../../kernel/errorMessage.js";

import { BinaryReader } from "../binaryContainer.js";
import {
  ParseFailureError,
  decodeLimit,
  malformedInput,
  parseFailureFromCause,
  truncatedInput,
  unsupportedInput,
  type LimitRef,
  type ParseFailure,
} from "../parseFailure.js";
import { decodeNuitkaName } from "./NuitkaNameCodec.js";
import {
  NUITKA_CRC_UNUSABLE_VALUE,
  NUITKA_FLAG_EXECUTABLE,
  NUITKA_FLAG_SYMLINK,
  NUITKA_KAX_MAGIC,
  NUITKA_KAY_MAGIC,
  NUITKA_POSIX_FLAGS_MASK,
  NUITKA_U32_SIZE,
  NUITKA_U64_SIZE,
  NUITKA_ZSTD_FRAME_MAGIC,
  nuitkaStoredCrc32,
  type NuitkaNameDialect,
} from "./NuitkaWireFormat.js";
import { zstdOutputLimitReached } from "./zstdOutputLimit.js";

/** Fixed format allowance: one KAY global frame decompresses to at most
 * 256 MiB; larger outputs are a limit failure. */
export const NUITKA_KAY_MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
const NUITKA_FORMAT = "nuitka";
const KAY_GLOBAL_FRAME_LIMIT: LimitRef = {
  name: "Nuitka KAY global frame",
  maximum: NUITKA_KAY_MAX_DECOMPRESSED_BYTES,
};
/** Limit names the reader maps onto its own budgets: a stop under either is
 * not evidence about the bytes, so it outranks every structural verdict. */
export const NUITKA_MEMBER_COUNT_LIMIT_NAME = "Nuitka member records";
export const NUITKA_EXPANDED_BYTES_LIMIT_NAME = "expanded bytes";
export const NUITKA_MEMBER_BYTES_LIMIT_NAME = "Nuitka member bytes";

const NAME_DIALECTS: readonly NuitkaNameDialect[] = ["posix", "windows"];

export interface NuitkaStreamMember {
  readonly entryIndex: number;
  readonly flags: number | null;
  readonly executable: boolean | null;
  readonly symlink: boolean | null;
  readonly linkTarget: string | null;
  readonly linkTargetHex?: string | null;
  readonly checksumDeclared: boolean;
  readonly crc32: number | null;
  readonly crcStatus: "declared" | "not-declared" | "absent";
  readonly declaredSize: number | null;
  readonly sourceName: string;
  readonly sourceNameHex: string;
  readonly compressedSize: number | null;
  readonly contentOffset: number | null;
}

export interface NuitkaStreamMismatch {
  readonly entryIndex: number;
  readonly declaredCrc32: number;
  readonly actualCrc32: number;
}

export type NuitkaArchiveMode = "none" | "single-stream" | "per-file-zstd";

export type NuitkaStreamParseResult =
  | {
      readonly status: "parsed";
      readonly magic: "KAX" | "KAY";
      readonly archiveMode: NuitkaArchiveMode;
      readonly checksumLayout: "with-crc32" | "without-crc32";
      readonly entries: readonly NuitkaStreamMember[];
      /** Present only when the caller chose record-and-continue and the
       * with-CRC reading disagrees; absent means every declared CRC matched. */
      readonly mismatches?: readonly NuitkaStreamMismatch[];
      readonly zeroPaddingBytes: number;
      readonly trailerStripped: boolean;
      /** Decompressed bytes produced while resolving the full stream
       * (per-file frames and the KAY global frame); charged to the
       * reader's `expanded_bytes` budget. */
      readonly decompressedBytes: number;
      /** The inflated KAY global frame, so the caller can reuse the
       * plaintext instead of inflating it a second time. `at` is the frame
       * offset within the payload this request parsed. */
      readonly kayGlobalFrame?: { readonly at: number; readonly plain: Buffer };
    }
  | {
      readonly status: "format-error";
      readonly offset: number;
      readonly entryIndex: number | null;
      readonly failure: ParseFailure;
    }
  | {
      readonly status: "integrity-error";
      readonly entries: readonly NuitkaStreamMember[];
      readonly mismatches: readonly NuitkaStreamMismatch[];
    };

export interface NuitkaStreamParseRequest {
  readonly payload: Buffer;
  readonly dialect: NuitkaNameDialect;
  /** Closed carriers must end exactly at the terminator; open section
   * carriers may carry other constants after the payload. */
  readonly closedCarrier: boolean;
  /** Total carrier range size, enabling the self-evident u64 length
   * trailer rule (`trailer == carrierLength - payloadLength`). */
  readonly carrierLength?: number;
  /** Caller choice for declared-CRC mismatches:
   * `fail` (default) keeps the typed integrity error; `record-and-continue`
   * returns the parsed stream with its `mismatches` so bytes stay reportable
   * as explicitly untrusted observations. */
  readonly crcMismatchPolicy?: "fail" | "record-and-continue";
  /** Records one reading may materialize before the terminator; a stream
   * with more stops at the record allowance instead of being read whole. */
  readonly maxRecords?: number;
  /** Expanded bytes the caller still admits; a per-file frame that declares
   * more stops before it is inflated. */
  readonly expandedBytesRemaining?: number;
  /** Per-member decompressed bytes the caller admits; checked before a
   * per-file frame is inflated. */
  readonly maxMemberBytes?: number;
}

export type NuitkaStreamProbeResult =
  | {
      readonly status: "located";
      readonly magic: "KAX" | "KAY";
      readonly archiveMode: NuitkaArchiveMode;
      readonly checksumLayout: "with-crc32" | "without-crc32" | "unknown";
      readonly firstRecord: NuitkaStreamMember;
      /** Decompressed bytes spent while confirming the first record
       * (KAY global prefix decompression, per-file first frame); charged
       * to the reader's `expanded_bytes` budget. */
      readonly expandedBytesUsed: number;
    }
  | {
      readonly status: "format-error";
      readonly offset: number;
      readonly entryIndex: number | null;
      readonly failure: ParseFailure;
    };

interface StreamReading {
  readonly ok: true;
  readonly entries: readonly NuitkaStreamMember[];
  readonly mismatches: readonly NuitkaStreamMismatch[];
  readonly terminatorEnd: number;
  readonly zeroPaddingBytes?: number;
  /** Set when the record allowance ended the walk before the terminator. */
  readonly recordCapReached?: true;
}

interface StreamFailure {
  readonly ok: false;
  readonly offset: number;
  readonly entryIndex: number;
  readonly failure: ParseFailure;
  /** Set when the reading reached the terminator and only the carrier
   * accounting failed; such failures describe the stream itself. */
  readonly atTerminator?: boolean;
}

interface StreamLayout {
  readonly dialect: NuitkaNameDialect;
  readonly withCrc: boolean;
  readonly perFile: boolean;
}

interface StreamBudget {
  /** Records one reading may materialize before the terminator. */
  readonly maxRecords: number;
  /** Expanded bytes the caller still admits for per-file frames. */
  readonly expandedBytesRemaining?: number;
  /** Per-member decompressed bytes the caller admits. */
  readonly maxMemberBytes?: number;
}

const WINDOWS_TERMINATOR_LENGTH = 2;

const streamTerminatorLength = (dialect: NuitkaNameDialect): number =>
  dialect === "windows" ? WINDOWS_TERMINATOR_LENGTH : 1;

const findNameTerminator = (
  bytes: Buffer,
  start: number,
  dialect: NuitkaNameDialect,
  end: number = bytes.length,
): {
  nameEnd: number;
  cursorAfter: number;
  scannedBytes: number;
} | null => {
  const limit = Math.min(end, bytes.length);
  if (dialect === "posix") {
    const index = bytes.subarray(start, limit).indexOf(0);
    return index === -1
      ? null
      : {
          nameEnd: start + index,
          cursorAfter: start + index + 1,
          scannedBytes: index + 1,
        };
  }
  for (let index = start; index + 1 < limit; index += 2) {
    if (bytes[index] === 0 && bytes[index + 1] === 0)
      return {
        nameEnd: index,
        cursorAfter: index + WINDOWS_TERMINATOR_LENGTH,
        scannedBytes: index - start + WINDOWS_TERMINATOR_LENGTH,
      };
  }
  return null;
};

/** Counts leading zero bytes, stopping at the first non-zero byte. */
const countLeadingZeros = (bytes: Buffer, start: number): number => {
  let count = 0;
  while (start + count < bytes.length && bytes[start + count] === 0) count += 1;
  return count;
};

/** Inflates one per-file frame under its declared size and the caller's
 * remaining budget, so the frame can never allocate past either. */
const inflateMemberFrame = (
  frame: Buffer,
  declaredSize: number,
  expandedBytesRemaining: number | undefined,
  frameStart: number,
): Buffer => {
  const at = { offset: frameStart, field: "member zstd frame" };
  if (
    expandedBytesRemaining !== undefined &&
    declaredSize > expandedBytesRemaining
  )
    throw decodeLimit(
      NUITKA_FORMAT,
      `member zstd frame declares ${String(declaredSize)} bytes, beyond the caller's remaining ${String(expandedBytesRemaining)} expanded bytes`,
      {
        name: NUITKA_EXPANDED_BYTES_LIMIT_NAME,
        maximum: expandedBytesRemaining,
        required: declaredSize,
      },
      at,
    );
  try {
    // A declared size of 0 still admits the empty frame: one byte is the
    // smallest ceiling Node accepts and any output then contradicts it.
    return zstdDecompressSync(frame, {
      maxOutputLength: Math.max(1, declaredSize),
    });
  } catch (error) {
    if (zstdOutputLimitReached(error))
      throw malformedInput(
        NUITKA_FORMAT,
        `member zstd frame decompresses beyond the declared ${String(declaredSize)} bytes`,
        at,
      );
    throw malformedInput(
      NUITKA_FORMAT,
      `member zstd frame failed to decompress (${errorMessage(error)})`,
      { ...at, cause: error },
    );
  }
};

/** Bytes the candidate walks may examine in total. The shared object lets a
 * recognition call bound every rejected candidate, not only the first two
 * successful ones. */
export interface NuitkaMemberStreamWalkBudget {
  remainingBytes: number;
}

/** A candidate walk exhausted its shared work allowance. It is not evidence
 * about the input, so it must not read as a malformed record. */
const NUITKA_WALK_BUDGET_EXCEEDED = Symbol("nuitka walk budget exceeded");

/** The record framing every KAX/KAY reading shares: name, POSIX flags, a
 * symlink target, the declared size/CRC, and the stored per-file frame span.
 * It advances past the record without materializing content, so carrier
 * identification and the full reader interpret one record layout. */
export interface NuitkaMemberRecordFraming {
  readonly emptyName: boolean;
  readonly nameEnd: number;
  readonly flags: number | null;
  readonly symlink: boolean;
  readonly linkTarget: string | null;
  /** Reversible hex of the target bytes including the NUL. */
  readonly linkTargetHex: string | null;
  readonly declaredSize: number | null;
  readonly declaredCrc: number | null;
  readonly frameLength: number | null;
  readonly contentOffset: number | null;
  readonly cursorAfter: number;
}

const readNuitkaMemberRecordFraming = (
  reader: BinaryReader,
  cursor: number,
  layout: StreamLayout,
  end: number,
  budget?: NuitkaMemberStreamWalkBudget,
): NuitkaMemberRecordFraming => {
  const { dialect } = layout;
  const bytes = reader.bytes;
  const spend = (count: number): void => {
    if (budget === undefined) return;
    if (count > budget.remainingBytes) {
      budget.remainingBytes = 0;
      throw NUITKA_WALK_BUDGET_EXCEEDED;
    }
    budget.remainingBytes -= count;
  };
  const nameLimit = Math.min(end, bytes.length);
  const name = findNameTerminator(bytes, cursor, dialect, nameLimit);
  if (name === null) {
    spend(Math.max(0, nameLimit - cursor));
    throw truncatedInput(NUITKA_FORMAT, "member name is not NUL-terminated", {
      offset: cursor,
      field: "member name",
    });
  }
  spend(name.scannedBytes);
  if (name.cursorAfter > end)
    throw truncatedInput(NUITKA_FORMAT, "member name overruns the stream", {
      offset: cursor,
      field: "member name",
    });
  if (name.nameEnd === cursor)
    return {
      emptyName: true,
      nameEnd: cursor,
      flags: null,
      symlink: false,
      linkTarget: null,
      linkTargetHex: null,
      declaredSize: null,
      declaredCrc: null,
      frameLength: null,
      contentOffset: null,
      cursorAfter: name.cursorAfter,
    };
  const terminatorLength = streamTerminatorLength(dialect);
  let cursorAfter = name.cursorAfter;
  let flags: number | null = null;
  let symlink = false;
  let linkTarget: string | null = null;
  let linkTargetHex: string | null = null;
  if (dialect === "posix") {
    if (cursorAfter >= end)
      throw truncatedInput(NUITKA_FORMAT, "member flags byte is truncated", {
        offset: cursorAfter,
        field: "member flags",
      });
    flags = reader.u8(cursorAfter);
    spend(1);
    if ((flags & ~NUITKA_POSIX_FLAGS_MASK) !== 0)
      throw malformedInput(
        NUITKA_FORMAT,
        `member flags byte has reserved bits set (0x${flags.toString(16)})`,
        { offset: cursorAfter, field: "member flags" },
      );
    cursorAfter += 1;
    symlink = (flags & NUITKA_FLAG_SYMLINK) !== 0;
  }
  let declaredSize: number | null = null;
  let declaredCrc: number | null = null;
  let frameLength: number | null = null;
  let contentOffset: number | null = null;
  if (symlink) {
    const linkName = findNameTerminator(bytes, cursorAfter, dialect, nameLimit);
    if (linkName === null) {
      spend(Math.max(0, nameLimit - cursorAfter));
      throw truncatedInput(
        NUITKA_FORMAT,
        "symlink target name is not NUL-terminated",
        { offset: cursorAfter, field: "symlink target" },
      );
    }
    spend(linkName.scannedBytes);
    if (linkName.nameEnd === cursorAfter)
      throw truncatedInput(
        NUITKA_FORMAT,
        "symlink target name is not NUL-terminated",
        { offset: cursorAfter, field: "symlink target" },
      );
    if (linkName.cursorAfter > end)
      throw truncatedInput(
        NUITKA_FORMAT,
        "symlink target name overruns the stream",
        { offset: cursorAfter, field: "symlink target" },
      );
    const linkBytes = reader.range(
      cursorAfter,
      linkName.nameEnd + terminatorLength - cursorAfter,
      "symlink target name",
    );
    const decodedTarget = decodeNuitkaName(linkBytes, dialect);
    linkTarget = decodedTarget.name;
    linkTargetHex = decodedTarget.hex;
    cursorAfter = linkName.cursorAfter;
  } else {
    if (end - cursorAfter < NUITKA_U64_SIZE)
      throw truncatedInput(NUITKA_FORMAT, "member size field is truncated", {
        offset: cursorAfter,
        field: "member size",
      });
    const size = reader.word(cursorAfter, 64);
    spend(NUITKA_U64_SIZE);
    if (size > BigInt(Number.MAX_SAFE_INTEGER))
      throw unsupportedInput(
        NUITKA_FORMAT,
        "member size exceeds the supported range",
        {
          offset: cursorAfter,
          field: "member size",
          undecodedContent: true,
        },
      );
    declaredSize = Number(size);
    cursorAfter += NUITKA_U64_SIZE;
    if (layout.withCrc) {
      if (end - cursorAfter < NUITKA_U32_SIZE)
        throw truncatedInput(NUITKA_FORMAT, "member CRC field is truncated", {
          offset: cursorAfter,
          field: "member crc32",
        });
      declaredCrc = reader.u32(cursorAfter);
      spend(NUITKA_U32_SIZE);
      cursorAfter += NUITKA_U32_SIZE;
    }
    if (layout.perFile) {
      if (end - cursorAfter < NUITKA_U32_SIZE)
        throw truncatedInput(
          NUITKA_FORMAT,
          "member zstd frame length is truncated",
          { offset: cursorAfter, field: "member zstd frame" },
        );
      frameLength = reader.u32(cursorAfter);
      spend(NUITKA_U32_SIZE);
      const frameStart = cursorAfter + NUITKA_U32_SIZE;
      if (frameLength > end - frameStart)
        throw truncatedInput(NUITKA_FORMAT, "member zstd frame is truncated", {
          offset: frameStart,
          field: "member zstd frame",
        });
      if (
        frameLength < NUITKA_ZSTD_FRAME_MAGIC.length ||
        !bytes
          .subarray(frameStart, frameStart + NUITKA_ZSTD_FRAME_MAGIC.length)
          .equals(NUITKA_ZSTD_FRAME_MAGIC)
      )
        throw malformedInput(
          NUITKA_FORMAT,
          "member zstd frame does not start with the zstd magic",
          { offset: frameStart, field: "member zstd frame" },
        );
      spend(NUITKA_ZSTD_FRAME_MAGIC.length);
      contentOffset = frameStart;
      cursorAfter = frameStart + frameLength;
    } else {
      if (declaredSize > end - cursorAfter)
        throw truncatedInput(NUITKA_FORMAT, "member content is truncated", {
          offset: cursorAfter,
          field: "member content",
        });
      contentOffset = cursorAfter;
      cursorAfter += declaredSize;
    }
  }
  return {
    emptyName: false,
    nameEnd: name.nameEnd,
    flags,
    symlink,
    linkTarget,
    linkTargetHex,
    declaredSize,
    declaredCrc,
    frameLength,
    contentOffset,
    cursorAfter,
  };
};

const readMemberRecord = (
  reader: BinaryReader,
  cursor: number,
  entryIndex: number,
  layout: StreamLayout,
  expandedBytesRemaining: number | undefined,
  maxMemberBytes: number | undefined,
): {
  member: NuitkaStreamMember | null;
  cursorAfter: number;
  mismatch: NuitkaStreamMismatch | null;
} => {
  const { dialect } = layout;
  const bytes = reader.bytes;
  const framing = readNuitkaMemberRecordFraming(
    reader,
    cursor,
    layout,
    bytes.length,
  );
  if (framing.emptyName)
    return { member: null, cursorAfter: framing.cursorAfter, mismatch: null };
  const terminatorLength = streamTerminatorLength(dialect);
  const nameBytes = reader.range(
    cursor,
    framing.nameEnd + terminatorLength - cursor,
    "member name",
  );
  let content: Buffer | null = null;
  if (!framing.symlink) {
    if (layout.perFile) {
      if (
        maxMemberBytes !== undefined &&
        framing.declaredSize! > maxMemberBytes
      )
        throw decodeLimit(
          NUITKA_FORMAT,
          `member declares ${String(framing.declaredSize)} bytes, beyond the ${String(maxMemberBytes)}-byte member_bytes limit`,
          {
            name: NUITKA_MEMBER_BYTES_LIMIT_NAME,
            maximum: maxMemberBytes,
            required: framing.declaredSize!,
          },
          { offset: framing.contentOffset!, field: "member zstd frame" },
        );
      const frame = reader.range(
        framing.contentOffset!,
        framing.frameLength!,
        "member zstd frame",
      );
      content = inflateMemberFrame(
        frame,
        framing.declaredSize!,
        expandedBytesRemaining,
        framing.contentOffset!,
      );
      if (content.length !== framing.declaredSize)
        throw malformedInput(
          NUITKA_FORMAT,
          `member zstd frame decompressed to ${content.length} bytes instead of the declared ${framing.declaredSize}`,
          { offset: framing.contentOffset!, field: "member zstd frame" },
        );
    } else {
      content = reader.range(
        framing.contentOffset!,
        framing.declaredSize!,
        "member content",
      );
    }
  }
  const decoded = decodeNuitkaName(nameBytes, dialect);
  let crc32Value: number | null = null;
  let crcStatus: NuitkaStreamMember["crcStatus"] = "absent";
  let checksumDeclared = false;
  // A symlink stores its target name only: the layout's CRC field does not
  // exist for it, so no checksum fact is declared.
  if (layout.withCrc && !framing.symlink) {
    checksumDeclared = true;
    if (framing.declaredCrc === NUITKA_CRC_UNUSABLE_VALUE) {
      crcStatus = "not-declared";
    } else {
      crcStatus = "declared";
      crc32Value = framing.declaredCrc;
    }
  }
  const member: NuitkaStreamMember = {
    entryIndex,
    flags: framing.flags,
    executable:
      framing.flags === null
        ? null
        : (framing.flags & NUITKA_FLAG_EXECUTABLE) !== 0,
    symlink: framing.flags === null ? null : framing.symlink,
    linkTarget: framing.linkTarget,
    linkTargetHex: framing.linkTargetHex,
    checksumDeclared,
    crc32: crc32Value,
    crcStatus,
    declaredSize: framing.declaredSize,
    sourceName: decoded.name,
    sourceNameHex: decoded.hex,
    compressedSize: framing.frameLength,
    contentOffset: framing.contentOffset,
  };
  const actualCrc32 = content === null ? null : crc32(content) >>> 0;
  const mismatch =
    crcStatus === "declared" &&
    actualCrc32 !== null &&
    nuitkaStoredCrc32(actualCrc32) !== framing.declaredCrc
      ? {
          entryIndex,
          declaredCrc32: framing.declaredCrc!,
          actualCrc32,
        }
      : null;
  return { member, cursorAfter: framing.cursorAfter, mismatch };
};

/** One structural walk over a KAX/KAY member stream for carrier
 * identification: every record uses the domain framing above, so a symlink
 * record is admitted the same way the full reader admits it, and no member
 * content is materialized or inflated. */
export type NuitkaMemberStreamWalk =
  | { readonly status: "terminated"; readonly terminatorEnd: number }
  | { readonly status: "malformed" }
  | { readonly status: "budget" };

/** One member's stored data span, resolved from framing without reading or
 * inflating its content. */
export interface NuitkaMemberSpan {
  readonly contentOffset: number;
  readonly contentLength: number;
}

export type NuitkaMemberSpanScan =
  | {
      readonly status: "complete";
      readonly spans: readonly NuitkaMemberSpan[];
      readonly terminatorEnd: number;
    }
  | { readonly status: "malformed" }
  | { readonly status: "budget" };

/** Enumerate stored member spans without materializing content. The same
 * framing owner drives this that drives carrier admission, so a containment
 * check cannot inflate a per-file frame outside the caller's budget. */
export const scanNuitkaMemberSpans = (
  bytes: Buffer,
  start: number,
  end: number,
  layout: StreamLayout,
  maxRecords: number,
  budget?: NuitkaMemberStreamWalkBudget,
  collectSpans = true,
): NuitkaMemberSpanScan => {
  const reader = new BinaryReader(bytes, true, "nuitka");
  let cursor = start;
  let members = 0;
  const spans: NuitkaMemberSpan[] = [];
  for (;;) {
    try {
      if (budget !== undefined && budget.remainingBytes <= 0)
        return { status: "budget" };
      const framing = readNuitkaMemberRecordFraming(
        reader,
        cursor,
        layout,
        end,
        budget,
      );
      if (framing.emptyName)
        return members >= 1
          ? {
              status: "complete",
              spans,
              terminatorEnd: framing.cursorAfter,
            }
          : { status: "malformed" };
      if (members >= maxRecords) return { status: "budget" };
      if (collectSpans && !framing.symlink && framing.contentOffset !== null) {
        const contentLength = framing.frameLength ?? framing.declaredSize;
        if (contentLength !== null && contentLength > 0)
          spans.push({
            contentOffset: framing.contentOffset,
            contentLength,
          });
      }
      members += 1;
      cursor = framing.cursorAfter;
    } catch (error) {
      if (error === NUITKA_WALK_BUDGET_EXCEEDED) return { status: "budget" };
      if (error instanceof ParseFailureError) return { status: "malformed" };
      throw error;
    }
  }
};

export const walkNuitkaMemberStream = (
  bytes: Buffer,
  start: number,
  end: number,
  layout: StreamLayout,
  budget?: NuitkaMemberStreamWalkBudget,
): NuitkaMemberStreamWalk => {
  const scanned = scanNuitkaMemberSpans(
    bytes,
    start,
    end,
    layout,
    Number.POSITIVE_INFINITY,
    budget,
    false,
  );
  return scanned.status === "complete"
    ? { status: "terminated", terminatorEnd: scanned.terminatorEnd }
    : { status: scanned.status };
};

const readStream = (
  bytes: Buffer,
  start: number,
  layout: StreamLayout,
  budget: StreamBudget,
): StreamReading | StreamFailure => {
  const reader = new BinaryReader(bytes, true, "nuitka KAX/KAY stream");
  const entries: NuitkaStreamMember[] = [];
  const mismatches: NuitkaStreamMismatch[] = [];
  let cursor = start;
  let entryIndex = 0;
  let expandedBytesRemaining = budget.expandedBytesRemaining;
  try {
    for (;;) {
      if (entries.length >= budget.maxRecords) {
        // Only the empty-name terminator may follow the last admitted
        // record; anything else is a further record the allowance excludes.
        const next = findNameTerminator(bytes, cursor, layout.dialect);
        return next !== null && next.nameEnd === cursor
          ? { ok: true, entries, mismatches, terminatorEnd: next.cursorAfter }
          : {
              ok: true,
              entries,
              mismatches,
              terminatorEnd: cursor,
              recordCapReached: true,
            };
      }
      const record = readMemberRecord(
        reader,
        cursor,
        entryIndex,
        layout,
        expandedBytesRemaining,
        budget.maxMemberBytes,
      );
      if (record.member === null)
        return {
          ok: true,
          entries,
          mismatches,
          terminatorEnd: record.cursorAfter,
        };
      entries.push(record.member);
      if (record.mismatch) mismatches.push(record.mismatch);
      if (layout.perFile && expandedBytesRemaining !== undefined)
        expandedBytesRemaining -= record.member.declaredSize ?? 0;
      cursor = record.cursorAfter;
      entryIndex += 1;
    }
  } catch (error) {
    // Only a reported parse failure describes the bytes; a host limit or a
    // defect is not evidence about the input and must not read as one.
    const parseFailure = parseFailureFromCause(error);
    if (parseFailure === undefined) throw error;
    return {
      ok: false,
      offset: cursor,
      entryIndex,
      failure: parseFailure.failure,
    };
  }
};

/** Applies the closed/open carrier terminator accounting to a reading. */
const applyTerminatorAccounting = (
  reading: StreamReading | StreamFailure,
  bytes: Buffer,
  closedCarrier: boolean,
): StreamReading | StreamFailure => {
  if (!reading.ok) return reading;
  const after = bytes.subarray(reading.terminatorEnd);
  if (after.length === 0) return { ...reading, zeroPaddingBytes: 0 };
  const padding = countLeadingZeros(bytes, reading.terminatorEnd);
  if (closedCarrier && padding !== after.length) {
    const at = reading.terminatorEnd + padding;
    return {
      ok: false,
      offset: at,
      entryIndex: reading.entries.length,
      failure: malformedInput(
        NUITKA_FORMAT,
        `stream has non-zero trailing bytes after the terminator at offset ${at}`,
        { offset: at, field: "stream terminator" },
      ).failure,
      atTerminator: true,
    };
  }
  return { ...reading, zeroPaddingBytes: padding };
};

const parseStreamReadings = (
  streamBytes: Buffer,
  dialect: NuitkaNameDialect,
  perFile: boolean,
  closedCarrier: boolean,
  budget: StreamBudget,
): {
  withCrc: StreamReading | StreamFailure;
  withoutCrc: StreamReading | StreamFailure;
} => {
  const read = (withCrc: boolean): StreamReading | StreamFailure => {
    const reading = readStream(
      streamBytes,
      0,
      { dialect, withCrc, perFile },
      budget,
    );
    // The record allowance ended the walk before the terminator: a limit on
    // the work is never a reading of the bytes, so it precedes the carrier
    // accounting that expects a terminator.
    if (reading.ok && reading.recordCapReached === true)
      return {
        ok: false,
        offset: reading.terminatorEnd,
        entryIndex: reading.entries.length,
        failure: decodeLimit(
          NUITKA_FORMAT,
          `member stream holds more than ${String(budget.maxRecords)} records before its terminator`,
          {
            name: NUITKA_MEMBER_COUNT_LIMIT_NAME,
            maximum: budget.maxRecords,
          },
          { offset: reading.terminatorEnd, field: "member record" },
        ).failure,
      };
    return applyTerminatorAccounting(reading, streamBytes, closedCarrier);
  };
  return { withCrc: read(true), withoutCrc: read(false) };
};

const ZSTD_FRAME_MAGIC_LENGTH = NUITKA_ZSTD_FRAME_MAGIC.length;

const PREFIX_INPUT_CHUNK_BYTES = 256 * 1024;
const PREFIX_ATTEMPT_MIN_BYTES = 1024;

export interface KayGlobalPrefixResult {
  /** Decompressed bytes produced before stopping (never retained beyond
   * this call; callers must not treat them as the full frame). */
  readonly plain: Buffer;
  readonly decompressedBytes: number;
  /** True when the frame fully decompressed under the fixed allowance. */
  readonly complete: boolean;
  /** True when the 256 MiB fixed allowance stopped decompression. */
  readonly truncated: boolean;
  /** True when the caller's byte allowance, tighter than the fixed one,
   * stopped decompression before a reading was decided. */
  readonly budgetStopped: boolean;
  /** Native zstd failure reason, when decompression errored. */
  readonly failed: string | null;
}

/**
 * Streaming KAY global prefix decompression for the identification phase
 * Feeds the frame through `createZstdDecompress` and stops as soon
 * as `accepts` confirms a first-record reading, instead of decompressing
 * the whole frame. The 256 MiB fixed allowance stays; a frame that exceeds
 * it reports `truncated` with the bytes produced before the ceiling.
 * A caller's `maxBytes` binds the inflate itself when it is tighter: the
 * frame stops at the first byte beyond it and reports `budgetStopped`, so
 * the caller's remaining `expanded_bytes` is never overspent before it is
 * checked. Acceptance retries follow the accumulated size geometrically so
 * a huge padded frame costs O(n log n) attempt work, not O(n²).
 */
export const decompressKayGlobalPrefix = async (
  frame: Buffer,
  accepts: (plain: Buffer) => boolean,
  signal?: AbortSignal,
  options: { readonly maxBytes?: number } = {},
): Promise<KayGlobalPrefixResult> => {
  const bound =
    options.maxBytes === undefined
      ? NUITKA_KAY_MAX_DECOMPRESSED_BYTES
      : Math.min(NUITKA_KAY_MAX_DECOMPRESSED_BYTES, options.maxBytes);
  const inflate = createZstdDecompress();
  const chunks: Buffer[] = [];
  let decompressed = 0;
  let attempted = 0;
  let accepted: Buffer | null = null;
  let failed: string | null = null;
  let stopped = false;
  let aborted = false;
  let finish: (() => void) | null = null;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const stop = (): void => {
    stopped = true;
    inflate.destroy();
  };
  const consider = (): void => {
    if (
      stopped ||
      decompressed < Math.max(attempted * 2, PREFIX_ATTEMPT_MIN_BYTES)
    )
      return;
    attempted = decompressed;
    const plain = Buffer.concat(chunks);
    if (accepts(plain)) {
      accepted = plain;
      stop();
    }
  };
  inflate.on("data", (chunk: Buffer) => {
    decompressed += chunk.length;
    // The binding bound (fixed allowance or a tighter caller allowance)
    // stops the inflate at the first byte beyond it.
    if (decompressed > bound) {
      stop();
      return;
    }
    chunks.push(chunk);
    consider();
  });
  inflate.on("error", (cause: unknown) => {
    // Errors after our own early stop come from destroying an in-flight
    // write, not from the frame itself; only a native failure while the
    // caller still cares is reported.
    if (stopped) return;
    failed = errorMessage(cause);
    stopped = true;
  });
  inflate.on("close", () => finish!());
  void (async () => {
    for (
      let offset = 0;
      offset < frame.length;
      offset += PREFIX_INPUT_CHUNK_BYTES
    ) {
      if (stopped || failed !== null) return;
      signal?.throwIfAborted();
      const chunk = frame.subarray(
        offset,
        Math.min(offset + PREFIX_INPUT_CHUNK_BYTES, frame.length),
      );
      if (!inflate.write(chunk))
        await new Promise<void>((resolve) => inflate.once("drain", resolve));
    }
    if (!stopped) inflate.end();
  })().catch((cause: unknown) => {
    // A caller's abort says nothing about the frame: it is rethrown below
    // as the caller's own reason, never reported as a decompression failure.
    if (signal?.aborted === true) aborted = true;
    else failed = errorMessage(cause);
    stop();
  });
  await done;
  if (aborted) signal?.throwIfAborted();
  if (accepted !== null)
    return {
      plain: accepted,
      decompressedBytes: decompressed,
      complete: false,
      truncated: false,
      budgetStopped: false,
      failed: null,
    };
  return undecidedPrefix({ chunks, decompressed, bound, stopped, failed });
};

/** The result of an inflate that accepted no reading. The fixed ceiling
 * outranks the caller's tighter allowance, which outranks an undecided stop. */
const undecidedPrefix = (state: {
  readonly chunks: readonly Buffer[];
  readonly decompressed: number;
  readonly bound: number;
  readonly stopped: boolean;
  readonly failed: string | null;
}): KayGlobalPrefixResult => {
  const plain = Buffer.concat(state.chunks);
  const undecided = { decompressedBytes: state.decompressed, complete: false };
  if (state.decompressed > NUITKA_KAY_MAX_DECOMPRESSED_BYTES)
    return {
      ...undecided,
      plain: plain.subarray(0, NUITKA_KAY_MAX_DECOMPRESSED_BYTES),
      truncated: true,
      budgetStopped: false,
      failed: null,
    };
  if (state.decompressed > state.bound)
    return {
      ...undecided,
      plain,
      truncated: false,
      budgetStopped: true,
      failed: null,
    };
  return {
    ...undecided,
    plain,
    complete: !state.stopped && state.failed === null,
    truncated: false,
    budgetStopped: false,
    failed: state.failed,
  };
};

const isGlobalFrame = (payload: Buffer): boolean =>
  payload
    .subarray(
      NUITKA_KAY_MAGIC.length,
      NUITKA_KAY_MAGIC.length + ZSTD_FRAME_MAGIC_LENGTH,
    )
    .equals(NUITKA_ZSTD_FRAME_MAGIC);

/** Strips the self-evident u64 payload-length trailer only when the stored
 * length equals the remaining carrier bytes. */
const stripPayloadLengthTrailer = (
  payload: Buffer,
  carrierLength: number | undefined,
): { payload: Buffer; trailerStripped: boolean } => {
  if (
    carrierLength === undefined ||
    payload.length <= NUITKA_U64_SIZE ||
    new BinaryReader(payload, true, "nuitka payload trailer").word(
      payload.length - NUITKA_U64_SIZE,
      64,
    ) !== BigInt(carrierLength - NUITKA_U64_SIZE)
  )
    return { payload, trailerStripped: false };
  return {
    payload: payload.subarray(0, payload.length - NUITKA_U64_SIZE),
    trailerStripped: true,
  };
};

const formatError = (
  offset: number,
  entryIndex: number | null,
  failure: ParseFailure,
): Extract<NuitkaStreamParseResult, { status: "format-error" }> => ({
  status: "format-error",
  offset,
  entryIndex,
  failure,
});

const notKaxKayMagic = (): ParseFailure =>
  malformedInput(NUITKA_FORMAT, "payload does not start with a KAX/KAY magic", {
    field: "magic",
  }).failure;

/** The whole KAY global frame under its binding limit: the caller's
 * remaining `expanded_bytes` when it is tighter than the fixed allowance,
 * otherwise the fixed allowance. A larger frame fails before its output
 * exists instead of after it was materialized. */
const inflateKayGlobalFrame = (
  frame: Buffer,
  expandedBytesRemaining: number | undefined,
): Buffer => {
  const kayGlobalFrameAt = {
    offset: NUITKA_KAY_MAGIC.length,
    field: "KAY global zstd frame",
  };
  try {
    return zstdDecompressSync(frame, {
      maxOutputLength:
        expandedBytesRemaining === undefined
          ? NUITKA_KAY_MAX_DECOMPRESSED_BYTES
          : Math.min(NUITKA_KAY_MAX_DECOMPRESSED_BYTES, expandedBytesRemaining),
    });
  } catch (error) {
    if (zstdOutputLimitReached(error)) {
      // The caller's remaining budget is the binding bound when it is
      // tighter than the fixed allowance, so raising it is the recovery.
      if (
        expandedBytesRemaining !== undefined &&
        expandedBytesRemaining < NUITKA_KAY_MAX_DECOMPRESSED_BYTES
      )
        throw decodeLimit(
          NUITKA_FORMAT,
          `the KAY global zstd frame decompresses beyond the caller's remaining ${String(expandedBytesRemaining)} expanded bytes`,
          {
            name: NUITKA_EXPANDED_BYTES_LIMIT_NAME,
            maximum: expandedBytesRemaining,
          },
          kayGlobalFrameAt,
        );
      throw decodeLimit(
        NUITKA_FORMAT,
        "KAY global zstd frame decompresses beyond the 256 MiB fixed allowance",
        KAY_GLOBAL_FRAME_LIMIT,
        kayGlobalFrameAt,
      );
    }
    throw malformedInput(
      NUITKA_FORMAT,
      `KAY global zstd frame failed to decompress (${errorMessage(error)})`,
      { ...kayGlobalFrameAt, cause: error },
    );
  }
};

/** A budget stop leaves its reading undecided, so it outranks the other
 * reading's integrity verdict and every structural failure: raising the
 * budget must be the recovery, never a verdict the bytes did not support. */
const budgetStopOf = (
  readings: readonly [
    StreamReading | StreamFailure,
    StreamReading | StreamFailure,
  ],
): StreamFailure | undefined =>
  readings.find(
    (reading): reading is StreamFailure =>
      !reading.ok && reading.failure.kind === "limit",
  );

export const parseKaxKayStream = (
  request: NuitkaStreamParseRequest,
): NuitkaStreamParseResult => {
  const { payload, dialect, closedCarrier } = request;
  const budget: StreamBudget = {
    maxRecords: request.maxRecords ?? Number.POSITIVE_INFINITY,
    ...(request.expandedBytesRemaining === undefined
      ? {}
      : { expandedBytesRemaining: request.expandedBytesRemaining }),
    ...(request.maxMemberBytes === undefined
      ? {}
      : { maxMemberBytes: request.maxMemberBytes }),
  };
  const stripped = stripPayloadLengthTrailer(payload, request.carrierLength);
  const body = stripped.payload;
  const isKax = body
    .subarray(0, NUITKA_KAX_MAGIC.length)
    .equals(NUITKA_KAX_MAGIC);
  const isKay = body
    .subarray(0, NUITKA_KAY_MAGIC.length)
    .equals(NUITKA_KAY_MAGIC);
  if (!isKax && !isKay) return formatError(0, null, notKaxKayMagic());

  let archiveMode: NuitkaArchiveMode;
  let streamBytes: Buffer;
  let decompressedBytes = 0;
  let kayGlobalFrame:
    | { readonly at: number; readonly plain: Buffer }
    | undefined;
  if (isKax) {
    archiveMode = "none";
    streamBytes = body.subarray(NUITKA_KAX_MAGIC.length);
  } else if (isGlobalFrame(body)) {
    archiveMode = "single-stream";
    try {
      streamBytes = inflateKayGlobalFrame(
        body.subarray(NUITKA_KAY_MAGIC.length),
        budget.expandedBytesRemaining,
      );
    } catch (error) {
      const parseFailure = parseFailureFromCause(error);
      if (parseFailure === undefined) throw error;
      return formatError(NUITKA_KAY_MAGIC.length, null, parseFailure.failure);
    }
    decompressedBytes = streamBytes.length;
    kayGlobalFrame = { at: NUITKA_KAY_MAGIC.length, plain: streamBytes };
  } else {
    archiveMode = "per-file-zstd";
    streamBytes = body.subarray(NUITKA_KAY_MAGIC.length);
  }

  const { withCrc, withoutCrc } = parseStreamReadings(
    streamBytes,
    dialect,
    archiveMode === "per-file-zstd",
    closedCarrier,
    budget,
  );
  if (archiveMode === "per-file-zstd")
    decompressedBytes = [withCrc, withoutCrc]
      .filter((reading): reading is StreamReading => reading.ok)
      .reduce(
        (total, reading) =>
          total +
          reading.entries.reduce(
            (sum, member) => sum + (member.declaredSize ?? 0),
            0,
          ),
        0,
      );

  // A fully CRC-verified reading is complete evidence even when the wrong
  // no-CRC interpretation ran into its record cap. A reading whose checksum
  // fields are all unusable is still only an alternate interpretation; it
  // may win only when no alternate reading stopped at a budget.
  const withCrcConsistent = withCrc.ok && withCrc.mismatches.length === 0;
  const withCrcHasUsableChecksum =
    withCrc.ok &&
    withCrc.entries.some((entry) => entry.crcStatus === "declared");
  const budgetStop = budgetStopOf([withoutCrc, withCrc]);
  if (
    withCrcConsistent &&
    (withCrcHasUsableChecksum || budgetStop === undefined)
  )
    return {
      status: "parsed",
      magic: isKax ? "KAX" : "KAY",
      archiveMode,
      checksumLayout: "with-crc32",
      entries: withCrc.entries,
      zeroPaddingBytes: withCrc.zeroPaddingBytes ?? 0,
      trailerStripped: stripped.trailerStripped,
      decompressedBytes,
      ...(kayGlobalFrame === undefined ? {} : { kayGlobalFrame }),
    };
  if (budgetStop !== undefined)
    return formatError(
      budgetStop.offset +
        (archiveMode === "single-stream" ? 0 : NUITKA_KAY_MAGIC.length),
      budgetStop.entryIndex,
      budgetStop.failure,
    );
  // The layout is chosen before the mismatch policy applies: a reading that
  // is consistent without CRC fields is the stream's layout whatever the
  // policy is. Only when no reading is consistent does a with-CRC reading
  // with mismatches survive, and only under record-and-continue.
  if (withoutCrc.ok)
    return {
      status: "parsed",
      magic: isKax ? "KAX" : "KAY",
      archiveMode,
      checksumLayout: "without-crc32",
      entries: withoutCrc.entries,
      zeroPaddingBytes: withoutCrc.zeroPaddingBytes ?? 0,
      trailerStripped: stripped.trailerStripped,
      decompressedBytes,
      ...(kayGlobalFrame === undefined ? {} : { kayGlobalFrame }),
    };
  if (withCrc.ok && request.crcMismatchPolicy === "record-and-continue")
    return {
      status: "parsed",
      magic: isKax ? "KAX" : "KAY",
      archiveMode,
      checksumLayout: "with-crc32",
      entries: withCrc.entries,
      mismatches: withCrc.mismatches,
      zeroPaddingBytes: withCrc.zeroPaddingBytes ?? 0,
      trailerStripped: stripped.trailerStripped,
      decompressedBytes,
      ...(kayGlobalFrame === undefined ? {} : { kayGlobalFrame }),
    };
  if (withCrc.ok)
    return {
      status: "integrity-error",
      entries: withCrc.entries,
      mismatches: withCrc.mismatches,
    };
  // Both readings failed: report the one that best describes the stream —
  // a terminator-accounting failure outranks field-level truncation, and
  // otherwise the reading that advanced farthest before failing (closer
  // to the real layout). Offsets stay in payload coordinates (the
  // decompressed global stream reports its own coordinates).
  const failures = [withCrc, withoutCrc].filter(
    (reading): reading is StreamFailure => !reading.ok,
  );
  const failure =
    failures.find((reading) => reading.atTerminator === true) ??
    failures.reduce((a, b) => (b.offset > a.offset ? b : a));
  return formatError(
    failure.offset +
      (archiveMode === "single-stream" ? 0 : NUITKA_KAY_MAGIC.length),
    failure.entryIndex,
    failure.failure,
  );
};

/**
 * The one name dialect whose complete reading reaches the terminator, for a
 * stream already held in memory (KAX and per-file KAY) whose first record
 * both dialects read alike: a POSIX record with an even-length name and
 * flags 0 has the same byte layout as a UTF-16LE record. `dialect` is `null`
 * when neither or both readings complete. The readings run in turn, so the
 * second is admitted against what the first left of the caller's expanded
 * budget; a budget stop leaves the dialect undecided. A KAY global frame is
 * never inflated for this; its dialect stays decided by the bounded head
 * probe.
 */
export const disambiguateKaxKayDialect = (
  request: NuitkaStreamParseRequest,
): {
  readonly dialect: NuitkaNameDialect | null;
  /** Decompressed bytes every dialect reading spent, decided or not. */
  readonly decompressedBytes: number;
  /** The budget stop that left the dialect undecided. */
  readonly budgetStop: ParseFailure | null;
} => {
  const { payload: body } = stripPayloadLengthTrailer(
    request.payload,
    request.carrierLength,
  );
  if (
    body.subarray(0, NUITKA_KAY_MAGIC.length).equals(NUITKA_KAY_MAGIC) &&
    isGlobalFrame(body)
  )
    return { dialect: null, decompressedBytes: 0, budgetStop: null };
  let decompressedBytes = 0;
  let budgetStop: ParseFailure | null = null;
  let remaining = request.expandedBytesRemaining;
  const complete = NAME_DIALECTS.filter((dialect) => {
    const result = parseKaxKayStream({
      ...request,
      dialect,
      crcMismatchPolicy: "record-and-continue",
      ...(remaining === undefined ? {} : { expandedBytesRemaining: remaining }),
    });
    if (result.status === "parsed") {
      decompressedBytes += result.decompressedBytes;
      if (remaining !== undefined) remaining -= result.decompressedBytes;
    } else if (result.status === "format-error") {
      const { failure } = result;
      // Any limit stop leaves the dialect undecided, so the caller can
      // recover by raising whichever budget bound the reading.
      if (failure.kind === "limit" && budgetStop === null) budgetStop = failure;
    }
    return result.status !== "format-error";
  });
  return {
    dialect: complete.length === 1 ? complete[0]! : null,
    decompressedBytes,
    budgetStop,
  };
};

/** Both CRC readings of the first record of `plain` under one dialect, in
 * `[withCrc, withoutCrc]` order; the probe and the prefix acceptance share
 * them so the first-record rule is spelled once. */
const firstRecordReadings = (
  plain: Buffer,
  dialect: NuitkaNameDialect,
  perFile: boolean,
  expandedBytesRemaining?: number,
  maxMemberBytes?: number,
): readonly [StreamReading | StreamFailure, StreamReading | StreamFailure] => {
  const budget: StreamBudget = {
    maxRecords: 1,
    ...(expandedBytesRemaining === undefined ? {} : { expandedBytesRemaining }),
    ...(maxMemberBytes === undefined ? {} : { maxMemberBytes }),
  };
  return [
    readStream(plain, 0, { dialect, withCrc: true, perFile }, budget),
    readStream(plain, 0, { dialect, withCrc: false, perFile }, budget),
  ];
};

/** Whether any CRC reading of this dialect resolves a first member record
 * from `plain`; shared by the probe and the carrier locator. */
export const firstRecordParses = (
  plain: Buffer,
  dialect: NuitkaNameDialect,
  perFile: boolean,
): boolean => {
  const [withCrc, withoutCrc] = firstRecordReadings(plain, dialect, perFile);
  return (
    (withCrc.ok && withCrc.entries.length > 0) ||
    (withoutCrc.ok && withoutCrc.entries.length > 0)
  );
};

/** Identification-phase bounded probe: reads
 * only the first member record under both CRC layouts and reports the
 * layout candidates without deciding between self-consistent readings. A
 * KAY global frame is decompressed as a streaming prefix that stops once
 * a first record resolves, never as one whole-frame buffer. */
export const probeKaxKayStreamFirstRecord = async (
  request: NuitkaStreamParseRequest,
  signal?: AbortSignal,
): Promise<NuitkaStreamProbeResult> => {
  const { payload, dialect } = request;
  const { payload: body } = stripPayloadLengthTrailer(
    payload,
    request.carrierLength,
  );
  const isKax = body
    .subarray(0, NUITKA_KAX_MAGIC.length)
    .equals(NUITKA_KAX_MAGIC);
  const isKay = body
    .subarray(0, NUITKA_KAY_MAGIC.length)
    .equals(NUITKA_KAY_MAGIC);
  if (!isKax && !isKay) return formatError(0, null, notKaxKayMagic());

  let archiveMode: NuitkaArchiveMode;
  let streamBytes: Buffer;
  let expandedBytesUsed = 0;
  let prefixTruncated = false;
  let prefixFailed: string | null = null;
  if (isKax) {
    archiveMode = "none";
    streamBytes = body.subarray(NUITKA_KAX_MAGIC.length);
  } else if (isGlobalFrame(body)) {
    archiveMode = "single-stream";
    const prefix = await decompressKayGlobalPrefix(
      body.subarray(NUITKA_KAY_MAGIC.length),
      (plain) => firstRecordParses(plain, dialect, false),
      signal,
    );
    streamBytes = prefix.plain;
    expandedBytesUsed = prefix.decompressedBytes;
    prefixTruncated = prefix.truncated;
    prefixFailed = prefix.failed;
  } else {
    archiveMode = "per-file-zstd";
    streamBytes = body.subarray(NUITKA_KAY_MAGIC.length);
  }

  const perFile = archiveMode === "per-file-zstd";
  const kayGlobalFrameAt = {
    offset: NUITKA_KAY_MAGIC.length,
    field: "KAY global zstd frame",
  };
  if (prefixFailed !== null)
    return formatError(
      NUITKA_KAY_MAGIC.length,
      null,
      malformedInput(
        NUITKA_FORMAT,
        `KAY global zstd frame failed to decompress (${prefixFailed})`,
        kayGlobalFrameAt,
      ).failure,
    );
  if (prefixTruncated)
    return formatError(
      NUITKA_KAY_MAGIC.length,
      null,
      decodeLimit(
        NUITKA_FORMAT,
        "KAY global zstd frame decompresses beyond the 256 MiB fixed allowance",
        KAY_GLOBAL_FRAME_LIMIT,
        kayGlobalFrameAt,
      ).failure,
    );

  const [withCrc, withoutCrc] = firstRecordReadings(
    streamBytes,
    dialect,
    perFile,
    request.expandedBytesRemaining,
    request.maxMemberBytes,
  );
  if (perFile && withCrc.ok && withCrc.entries.length > 0)
    expandedBytesUsed = withCrc.entries[0]!.declaredSize ?? 0;
  else if (perFile && withoutCrc.ok && withoutCrc.entries.length > 0)
    expandedBytesUsed = withoutCrc.entries[0]!.declaredSize ?? 0;
  // An empty stream (immediate terminator) is not recognized as Nuitka, and
  // a stream that only parses under one CRC layout keeps that layout instead
  // of failing because the other reading broke.
  if (withCrc.ok && withCrc.entries.length > 0) {
    const firstRecord = withCrc.entries[0]!;
    if (withoutCrc.ok && withoutCrc.entries.length > 0)
      return {
        status: "located",
        magic: isKax ? "KAX" : "KAY",
        archiveMode,
        checksumLayout: "unknown",
        firstRecord,
        expandedBytesUsed,
      };
    return {
      status: "located",
      magic: isKax ? "KAX" : "KAY",
      archiveMode,
      checksumLayout: "with-crc32",
      firstRecord,
      expandedBytesUsed,
    };
  }
  if (withoutCrc.ok && withoutCrc.entries.length > 0)
    return {
      status: "located",
      magic: isKax ? "KAX" : "KAY",
      archiveMode,
      checksumLayout: "without-crc32",
      firstRecord: withoutCrc.entries[0]!,
      expandedBytesUsed,
    };
  const budgetStop = budgetStopOf([withoutCrc, withCrc]);
  if (budgetStop !== undefined)
    return formatError(
      budgetStop.offset,
      budgetStop.entryIndex,
      budgetStop.failure,
    );
  if (withCrc.ok)
    return formatError(
      0,
      0,
      malformedInput(
        NUITKA_FORMAT,
        "stream terminates at an empty member name",
        { field: "member name" },
      ).failure,
    );
  return formatError(withCrc.offset, withCrc.entryIndex, withCrc.failure);
};
