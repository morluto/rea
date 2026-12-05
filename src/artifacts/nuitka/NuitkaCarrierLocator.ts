/** Nuitka carrier locator: bounded admission of `KAX`/`KAY` payloads and
 * TOC payloads in file-backed PE sections, the `RT_RCDATA/27` resource,
 * ELF `.rodata`, Mach-O named sections (thin and per-slice in fat
 * containers), the PE certificate-table overlay boundary, and
 * self-describing appended tails, a tail behind a recognized native image
 * included.
 *
 * A magic site becomes a stream candidate only when a complete field
 * stream parses self-consistently from that exact offset; bare-magic false
 * positives are dropped. TOC payloads carry no release magic: the
 * debug `KAYKAY!\0` prefix is scanned as a marker, and the release head is
 * confirmed by structural probing of the two u64 sizes plus a full
 * `parseNuitkaToc` admission whose body accounting fixes the payload end
 * exactly. Scanned bytes count against `metadata_read_bytes` and every
 * decompression during recognition, for rejected candidates too, counts
 * against the caller's `expanded_bytes` before it is inflated; an exhausted
 * allowance reports `limited` instead of `absent`. Multiple self-consistent
 * candidates report `conflict` — stream and TOC interpretations never
 * overwrite each other and candidates are never picked by score, except that
 * fat slices are located independently and one candidate per slice may
 * coexist. A magic site inside the range an admitted payload accounts for
 * is that payload's member content, not a second carrier. Admission inside
 * one carrier stops at the second candidate; the conflict then names the
 * first two and the unexamined remainder. The
 * resource directory is walked cursor-style; the resource payload is never
 * read whole beyond its self-describing trailer.
 */
import { readPeImageHeaders } from "../../domain/pe/peImageHeaders.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { BinaryReader } from "../../domain/binaryContainer.js";
import {
  decompressKayGlobalPrefix,
  firstRecordParses,
} from "../../domain/nuitka/NuitkaKaxKayStreamParser.js";
import { parseNuitkaPayloadHeader } from "../../domain/nuitka/NuitkaPayloadHeaderParser.js";
import {
  parseNuitkaToc,
  type NuitkaTocEntryFacts,
} from "../../domain/nuitka/NuitkaTocParser.js";
import { withTypedCancellation } from "./NuitkaTypedCancellation.js";
import {
  elfNamedSectionSpans,
  machoNamedSectionSpans,
  nativeContainerOf,
  peFileBackedSectionSpans,
  peResourceDataSpan,
} from "./NuitkaContainerSpans.js";
import { NuitkaRangeReader } from "./NuitkaRangeReader.js";

export interface NuitkaCarrierTocFacts {
  readonly tocOffset: number;
  readonly tocSize: number;
  readonly bodyOffset: number;
  /** Member bytes the body accounts for (uncompressed total or the
   * decompressed frame length). */
  readonly bodySize: number;
  /** Stored body span starting at `bodyOffset` (the raw `body_size`
   * header field); the stream-level frame length for a zstd body. */
  readonly storedBodySize: number;
  readonly entryLayout: "toc-with-crc32" | "toc-without-crc32";
  readonly compression: "none" | "zstd";
  readonly debugPrefix: boolean;
  readonly headerByteLength: number;
  readonly entries: readonly NuitkaTocEntryFacts[];
}

export interface NuitkaCarrierCandidate {
  readonly carrier:
    | "pe-section"
    | "pe-resource"
    | "pe-certificate-overlay"
    | "elf-section"
    | "macho-section"
    | "appended-tail";
  readonly payloadOffset: number;
  readonly payloadLength: number;
  readonly layout: "kax-kay-stream" | "toc";
  readonly magic: "KAX" | "KAY" | null;
  readonly resourceId: number | null;
  /** PE security-directory certificate table location when the candidate
   * came from a signed-image overlay span; `null` elsewhere. */
  readonly certificateTableOffset: number | null;
  /** Host header machine value (ELF `e_machine`, PE COFF `machine`); the
   * layout never depends on it, it is only recorded. `null`
   * for containers without such a header field. */
  readonly machine: number | null;
  /** Fat Mach-O slice name when the candidate came from one slice; absent
   * for thin images and non-Mach-O carriers. */
  readonly sliceName?: string;
  /** Confirmed TOC facts for a `layout: "toc"` candidate. */
  readonly toc?: NuitkaCarrierTocFacts;
}

export type NuitkaCarrierLocation =
  | {
      readonly status: "located";
      readonly candidates: readonly NuitkaCarrierCandidate[];
      /** Structure bytes read while admitting the candidate. */
      readonly readBytes: number;
      /** Decompressed bytes spent admitting the candidate (KAY global
       * prefix decompression), charged to `expanded_bytes`. */
      readonly expandedBytesUsed: number;
      /** Non-fatal boundary facts, e.g. an invalid certificate table that
       * forced the payload end back to the physical file end. */
      readonly limitations?: readonly string[];
    }
  | {
      readonly status: "conflict";
      readonly candidates: readonly NuitkaCarrierCandidate[];
      readonly readBytes: number;
      readonly expandedBytesUsed: number;
      readonly limitations?: readonly string[];
      /** Admission stopped at the second candidate: one carrier holds one
       * payload, so later magic sites were not examined and `candidates`
       * holds the first two only. */
      readonly stoppedEarly?: true;
    }
  | {
      readonly status: "limited";
      /** The limit that ended admission: scanned bytes, the caller's
       * expanded bytes, or the admitted member count. */
      readonly parameter: NuitkaLocatorLimit;
      readonly readBytes: number;
    }
  | { readonly status: "absent" };

export type NuitkaLocatorLimit =
  | "artifact_limits.nuitka.metadata_read_bytes"
  | "artifact_limits.nuitka.expanded_bytes"
  | "artifact_limits.nuitka.member_count";

export interface NuitkaCarrierLocatorOptions {
  readonly metadataReadBytes?: number;
  /** Expanded bytes the caller still admits. Every decompression during
   * recognition (KAY global prefixes and compressed TOC bodies, for rejected
   * candidates too) draws from this one allowance and never inflates past it;
   * an allowance that ends a decompression before it is decided reports
   * `limited` for `expanded_bytes` instead of `absent`. */
  readonly expandedBytes?: number;
  /** Members the caller admits across the artifact. A TOC with more entries
   * than this stays undecided instead of being parsed to its end. */
  readonly memberCount?: number;
}

/**
 * One shared allowance for every decompression during recognition. Rejected
 * candidates spend from it too, so the caller's `expanded_bytes` binds the
 * inflate itself and not only the verdict after it.
 */
interface RecognitionLedger {
  readonly options: NuitkaCarrierLocatorOptions;
  expandedUsed: number;
  /** The first allowance that ended an admission before it was decided. */
  stop: NuitkaLocatorLimit | null;
}

const beginRecognition = (
  options: NuitkaCarrierLocatorOptions | undefined,
): RecognitionLedger => ({
  options: options ?? {},
  expandedUsed: 0,
  stop: null,
});

/** What one recognition run shares: the image under examination, the ledger
 * every decompression draws from, and the caller's signal. Admission steps
 * take this context instead of the three values one by one. */
interface Recognition {
  readonly image: Buffer;
  readonly ledger: RecognitionLedger;
  readonly signal: AbortSignal | undefined;
}

/** The caller's remaining allowance for the next decompression; `undefined`
 * when no caller allowance is set and only the fixed format ceiling binds. */
const remainingExpanded = (ledger: RecognitionLedger): number | undefined =>
  ledger.options.expandedBytes === undefined
    ? undefined
    : Math.max(0, ledger.options.expandedBytes - ledger.expandedUsed);

const chargeExpanded = (
  ledger: RecognitionLedger,
  bytes: number,
  stopped: boolean,
): void => {
  ledger.expandedUsed += bytes;
  if (stopped && ledger.stop === null)
    ledger.stop = "artifact_limits.nuitka.expanded_bytes";
};

const limitedLocation = (
  reader: NuitkaRangeReader,
  parameter: NuitkaLocatorLimit = "artifact_limits.nuitka.metadata_read_bytes",
): NuitkaCarrierLocation => ({
  status: "limited",
  parameter,
  readBytes: reader.readBytes,
});

const KAX_MAGIC = Buffer.from("KAX", "latin1");
const KAY_MAGIC = Buffer.from("KAY", "latin1");
const ZSTD_FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const CARRIER_MAGIC_BYTES = KAX_MAGIC.length;
/** Debug TOC builds prefix the head with this marker; it is scanned like a
 * magic because a release TOC payload has no magic at all. */
const TOC_DEBUG_MAGIC = Buffer.from("KAYKAY!\0", "latin1");
const NAME_CHAR_LIMIT = 4096;
const RESOURCE_ID_NUITKA_PAYLOAD = 27;
const SCAN_WINDOW_BYTES = 4096;
// The overlap must cover the widest scanned token (the 8-byte TOC head)
// so a token crossing a window boundary is still seen whole.
const SCAN_OVERLAP_BYTES = TOC_DEBUG_MAGIC.length - 1;
const DEFAULT_METADATA_READ_BYTES = 64 * 1024 * 1024;
const POSIX_FLAG_MASK = 0b11;
const POSIX_SYMLINK_FLAG = 0b10;
const RESOURCE_TRAILER_BYTES = 8;
const U64_BYTES = 8;
const U32_BYTES = 4;
const DIALECTS = ["posix", "windows"] as const;
type Dialect = (typeof DIALECTS)[number];
const CRC_MODES = [false, true] as const;
/** Cheap windowed pre-check for a release TOC head: the first u64 must be a
 * plausible `toc_size` that fits in the remaining span. The floor is the
 * smallest legal TOC entry (12-byte fixed fields plus a one-character name),
 * so an empty or truncated head is rejected before the full admission runs. */
const MIN_TOC_BYTES = 12 + 2;
/** The format's own `toc_size` ceiling. */
const TOC_SIZE_CEILING = 256 * 1024 * 1024;

/**
 * The `toc_size` at `at` when it is plausible, else `null`. Read from raw
 * bytes: every offset of every section is probed, and a value up to the
 * ceiling fixes the top four bytes to zero and caps byte 3, so almost every
 * offset is rejected without allocating a reader or a BigInt.
 */
const tocSizePlausible = (view: Buffer, at: number): number | null => {
  if (at + U64_BYTES > view.length) return null;
  if (
    view[at + 4] !== 0 ||
    view[at + 5] !== 0 ||
    view[at + 6] !== 0 ||
    view[at + 7] !== 0
  )
    return null;
  const high = view[at + 3]!;
  if (high > TOC_SIZE_CEILING >>> 24) return null;
  const tocSize =
    view[at]! | (view[at + 1]! << 8) | (view[at + 2]! << 16) | (high << 24);
  return tocSize >= MIN_TOC_BYTES && tocSize <= TOC_SIZE_CEILING
    ? tocSize
    : null;
};

const tocHeadPlausible = (
  view: Buffer,
  at: number,
  spanLeft: number,
): boolean => {
  const tocSize = tocSizePlausible(view, at);
  return tocSize !== null && tocSize + U64_BYTES * 2 <= spanLeft;
};

// ELF carrier section table: Linux onefile payload lives in
// `.rodata`; unrelated sections are never scanned. e_machine plays no part.
const ELF_CARRIER_SECTIONS: readonly string[] = [".rodata"];
// Mach-O carrier section names: at least `__const`, where real
// macOS onefile payloads live.
const MACHO_CARRIER_SECTIONS: readonly string[] = ["__const"];
const CERTIFICATE_DIRECTORY_INDEX = 4;
const CERTIFICATE_ALIGN = 8;

interface NameRead {
  readonly empty: boolean;
  readonly next: number;
}

/** A byte range in which magic sites may become carrier candidates; the
 * payload ends at `endOffset` (exclusive), bounded by the owning structure. */
interface CarrierSpan {
  readonly carrier: NuitkaCarrierCandidate["carrier"];
  readonly offset: number;
  readonly size: number;
  readonly endOffset: number;
  /** Certificate table bounding this span (PE signed overlay only). */
  readonly certificateTableOffset?: number;
  /** Host header machine value; carried onto every candidate. */
  readonly machine?: number;
}

const magicAt = (bytes: Buffer, offset: number): "KAX" | "KAY" | undefined => {
  if (bytes.subarray(offset, offset + CARRIER_MAGIC_BYTES).equals(KAX_MAGIC))
    return "KAX";
  if (bytes.subarray(offset, offset + CARRIER_MAGIC_BYTES).equals(KAY_MAGIC))
    return "KAY";
  return undefined;
};

/** Full TOC structural admission at `offset`: the head sizes
 * plus a complete `parseNuitkaToc` whose body accounting fixes the payload
 * end exactly. `allowDebugPrefix` permits the `KAYKAY!` head for the
 * scanned-marker path; the release probe rejects it so the cheap windowed
 * pre-check never opens the prefixed head twice. The caller's allowances
 * bind inside the parser: a TOC with more members than admitted is not read
 * to its end, and a compressed body beyond the remaining expanded bytes is
 * never materialized. An allowance that ends the admission is recorded on
 * the ledger and the admission stays undecided. */
const tocAdmissionAt = (
  recognition: Recognition,
  offset: number,
  end: number,
  allowDebugPrefix: boolean,
): { facts: NuitkaCarrierTocFacts; payloadLength: number } | undefined => {
  const { image: bytes, ledger } = recognition;
  const payload = bytes.subarray(offset, end);
  const header = parseNuitkaPayloadHeader(payload);
  if (header.status !== "parsed") return undefined;
  if (header.debugPrefix && !allowDebugPrefix) return undefined;
  const remaining = remainingExpanded(ledger);
  const parsed = parseNuitkaToc(payload, header, {
    // One record past the allowance proves the member count is exceeded
    // without reading the rest of an oversized TOC.
    ...(ledger.options.memberCount === undefined
      ? {}
      : { maxEntries: ledger.options.memberCount + 1 }),
    ...(remaining === undefined ? {} : { expandedBytesRemaining: remaining }),
  });
  if (parsed.status === "budget") {
    if (ledger.stop === null)
      ledger.stop =
        parsed.budget === "member_count"
          ? "artifact_limits.nuitka.member_count"
          : "artifact_limits.nuitka.expanded_bytes";
    return undefined;
  }
  if (parsed.status !== "parsed") return undefined;
  // The parser stops one record past the allowance; a TOC that holds exactly
  // one record more than admitted parses to its end, so the count is checked
  // here as well.
  if (
    ledger.options.memberCount !== undefined &&
    parsed.entries.length > ledger.options.memberCount
  ) {
    if (ledger.stop === null)
      ledger.stop = "artifact_limits.nuitka.member_count";
    return undefined;
  }
  // Confirming a compressed body decompressed it once; that spend joins the
  // shared allowance.
  if (parsed.compression === "zstd")
    chargeExpanded(ledger, parsed.bodySize, false);
  return {
    payloadLength: parsed.bodyOffset + header.bodySize,
    facts: {
      tocOffset: parsed.tocOffset,
      tocSize: parsed.tocSize,
      bodyOffset: parsed.bodyOffset,
      bodySize: parsed.bodySize,
      storedBodySize: header.bodySize,
      entryLayout: parsed.entryLayout,
      compression: parsed.compression,
      debugPrefix: header.debugPrefix,
      headerByteLength: parsed.headerByteLength,
      entries: parsed.entries,
    },
  };
};

/** Narrow (POSIX) or UTF-16LE (Windows) name up to its NUL terminator. */
const readName = (
  bytes: Buffer,
  at: number,
  end: number,
  dialect: Dialect,
): NameRead | undefined => {
  if (at >= end) return undefined;
  if (dialect === "windows") {
    let units = 0;
    let cursor = at;
    while (cursor + 2 <= end) {
      if (new BinaryReader(bytes, true, "nuitka").u16(cursor) === 0)
        return { empty: units === 0, next: cursor + 2 };
      units += 1;
      cursor += 2;
      if (units > NAME_CHAR_LIMIT) return undefined;
    }
    return undefined;
  }
  const nul = bytes.indexOf(0, at);
  if (nul < 0 || nul >= end || nul - at > NAME_CHAR_LIMIT) return undefined;
  return { empty: nul === at, next: nul + 1 };
};

/**
 * One KAX-plaintext / KAY-per-file record walk up to the empty-name
 * terminator; CRC presence is ambiguous at admission, so both interpretations
 * are tried by the caller and either complete parse counts as consistent.
 * Returns the cursor just past the terminator, or `null` when no reading
 * parses; closed carriers use the cursor for trailing-byte accounting.
 */
const streamSelfConsistent = (
  bytes: Buffer,
  at: number,
  end: number,
  dialect: Dialect,
  withCrc: boolean,
): number | null => {
  const reader = new BinaryReader(bytes, true, "nuitka");
  let cursor = at;
  let members = 0;
  for (;;) {
    const name = readName(bytes, cursor, end, dialect);
    if (name === undefined) return null;
    if (name.empty) return members >= 1 ? name.next : null;
    cursor = name.next;
    if (dialect === "posix") {
      if (cursor >= end) return null;
      const flags = reader.u8(cursor);
      cursor += 1;
      if ((flags & ~POSIX_FLAG_MASK) !== 0) return null;
      if ((flags & POSIX_SYMLINK_FLAG) !== 0) {
        const target = readName(bytes, cursor, end, "posix");
        if (target === undefined || target.empty) return null;
        cursor = target.next;
        members += 1;
        continue;
      }
    }
    if (end - cursor < U64_BYTES) return null;
    const size = reader.word(cursor, 64);
    cursor += U64_BYTES;
    if (size > BigInt(end - cursor)) return null;
    if (withCrc) {
      if (end - cursor < U32_BYTES) return null;
      cursor += U32_BYTES;
    }
    cursor += Number(size);
    members += 1;
  }
};

/**
 * KAY global admission decompresses a streaming prefix only until one
 * dialect/CRC reading resolves a first member record. The caller's remaining
 * `expanded_bytes` binds the inflate itself when it is tighter than the
 * 256 MiB fixed allowance; bytes produced are charged to the shared ledger
 * whether the frame is admitted or rejected, and an allowance that stops the
 * decompression before a reading resolves leaves the frame undecided.
 */
const kayGlobalSelfConsistent = async (
  recognition: Recognition,
  at: number,
  end: number,
): Promise<boolean> => {
  const { image: bytes, ledger, signal } = recognition;
  if (
    end - at < ZSTD_FRAME_MAGIC.length ||
    !bytes.subarray(at, at + ZSTD_FRAME_MAGIC.length).equals(ZSTD_FRAME_MAGIC)
  )
    return false;
  const remaining = remainingExpanded(ledger);
  const prefix = await decompressKayGlobalPrefix(
    bytes.subarray(at, end),
    (plain) =>
      DIALECTS.some((dialect) =>
        CRC_MODES.some((withCrc) => firstRecordParses(plain, dialect, withCrc)),
      ),
    signal,
    // No caller allowance leaves only the fixed format ceiling.
    remaining === undefined ? {} : { maxBytes: remaining },
  );
  chargeExpanded(ledger, prefix.decompressedBytes, prefix.budgetStopped);
  if (prefix.failed !== null || prefix.truncated || prefix.budgetStopped)
    return false;
  return DIALECTS.some((dialect) =>
    CRC_MODES.some((withCrc) =>
      firstRecordParses(prefix.plain, dialect, withCrc),
    ),
  );
};

const kayPerFileSelfConsistent = (
  bytes: Buffer,
  at: number,
  end: number,
  dialect: Dialect,
  withCrc: boolean,
): number | null => {
  let cursor = at;
  let members = 0;
  for (;;) {
    const name = readName(bytes, cursor, end, dialect);
    if (name === undefined) return null;
    if (name.empty) return members >= 1 ? name.next : null;
    cursor = name.next;
    // POSIX per-file records keep the u8 flags byte.
    if (dialect === "posix") {
      if (cursor >= end) return null;
      const flags = new BinaryReader(bytes, true, "nuitka").u8(cursor);
      if ((flags & ~POSIX_FLAG_MASK) !== 0) return null;
      cursor += 1;
    }
    if (end - cursor < U64_BYTES + U32_BYTES + (withCrc ? U32_BYTES : 0))
      return null;
    // Declared size is the decompressed member size and may legitimately
    // exceed the carrier remainder; the stored advance is bounded
    // by the archive_size frame check below.
    const size = new BinaryReader(bytes, true, "nuitka").word(cursor, 64);
    if (size > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    cursor += U64_BYTES;
    if (withCrc) cursor += U32_BYTES;
    const frameBytes = new BinaryReader(bytes, true, "nuitka").u32(cursor);
    cursor += U32_BYTES;
    if (
      frameBytes < ZSTD_FRAME_MAGIC.length ||
      frameBytes > end - cursor ||
      !bytes
        .subarray(cursor, cursor + ZSTD_FRAME_MAGIC.length)
        .equals(ZSTD_FRAME_MAGIC)
    )
      return null;
    cursor += frameBytes;
    members += 1;
  }
};

const kaySelfConsistent = async (
  recognition: Recognition,
  at: number,
  end: number,
): Promise<{ ok: boolean; streamEnd: number | null }> => {
  const bytes = recognition.image;
  const stream = at + CARRIER_MAGIC_BYTES;
  const global = await kayGlobalSelfConsistent(recognition, stream, end);
  if (global)
    return {
      ok: true,
      // A global frame ends inside decompressed space, so its stream end is
      // not checkable at admission.
      streamEnd: null,
    };
  for (const dialect of DIALECTS)
    for (const withCrc of CRC_MODES) {
      const endAt = kayPerFileSelfConsistent(
        bytes,
        stream,
        end,
        dialect,
        withCrc,
      );
      if (endAt !== null) return { ok: true, streamEnd: endAt };
    }
  return { ok: false, streamEnd: null };
};

/** Closed carriers (the resource 27 payload and the self-describing tail)
 * end exactly at the payload; only zero padding may follow the stream
 * terminator, nonzero bytes contradict the self-evident boundary.
 * A KAY global frame ends inside decompressed space, so
 * its endpoint is not checkable at admission and stays unchecked. */
const closedCarriers: readonly NuitkaCarrierCandidate["carrier"][] = [
  "pe-resource",
  "appended-tail",
];

const closedTrailingClear = (
  bytes: Buffer,
  carrier: NuitkaCarrierCandidate["carrier"],
  from: number,
  end: number,
): boolean =>
  !closedCarriers.includes(carrier) ||
  !bytes.subarray(from, end).some((byte) => byte !== 0);

/** Admits one candidate by parsing its bytes. `payloadEnd` is the exclusive
 * end of the byte range an admitted payload accounts for: a magic site inside
 * that range is the payload's own member content (an unpacked onefile can
 * hold another Nuitka image), never a second root carrier. */
const payloadSelfConsistent = async (
  recognition: Recognition,
  candidate: NuitkaCarrierCandidate,
): Promise<{ ok: boolean; payloadEnd: number | null }> => {
  const image = recognition.image;
  const end = candidate.payloadOffset + candidate.payloadLength;
  if (candidate.magic === "KAX") {
    // A misaligned dialect/CRC reading can terminate at a different cursor
    // than the true layout, so on a closed carrier every reading must get a
    // chance at the trailing-byte check: the true layout is the one whose
    // terminator is followed only by zero padding (CRC evidence grading).
    const stream = candidate.payloadOffset + CARRIER_MAGIC_BYTES;
    let anyParse = false;
    let trailingClear = false;
    let admittedEnd: number | null = null;
    for (const dialect of DIALECTS) {
      for (const withCrc of CRC_MODES) {
        const endAt = streamSelfConsistent(
          image,
          stream,
          end,
          dialect,
          withCrc,
        );
        if (endAt === null) continue;
        anyParse = true;
        if (closedTrailingClear(image, candidate.carrier, endAt, end)) {
          trailingClear = true;
          admittedEnd = endAt;
          break;
        }
      }
      if (trailingClear) break;
    }
    return {
      ok: anyParse && trailingClear,
      payloadEnd: trailingClear ? admittedEnd : null,
    };
  }
  const { ok, streamEnd } = await kaySelfConsistent(
    recognition,
    candidate.payloadOffset,
    end,
  );
  const admitted =
    ok &&
    (streamEnd === null ||
      closedTrailingClear(image, candidate.carrier, streamEnd, end));
  return {
    ok: admitted,
    // A global frame consumes the whole payload range; its members live in
    // decompressed space, so any magic site inside the frame is frame content.
    payloadEnd: admitted ? (streamEnd ?? end) : null,
  };
};

const CONFLICT_STOP_LIMITATION =
  "Nuitka carrier admission stopped at the second self-consistent candidate; later magic sites were not examined, so the candidate list is not complete.";

/** A byte range an admitted candidate accounts for. */
interface AdmittedRange {
  readonly start: number;
  readonly end: number;
}

/** Windowed scan over the given spans. `KAX`/`KAY` magic sites admit
 * stream candidates; the debug `KAYKAY!` marker admits a prefixed TOC and
 * the release TOC head is confirmed by a structural probe over the windowed
 * bytes. Each hit must admit fully before it becomes a candidate; stream
 * and TOC interpretations at one offset are separate candidates and their
 * coexistence is a conflict, never a scored choice. Hits are admitted in
 * offset order, and a hit inside the range an admitted payload already
 * accounts for is that payload's member content (an unpacked onefile can
 * hold another Nuitka image), never a second root carrier. One carrier holds
 * one payload, so admission stops at the second self-consistent candidate.
 * Every decompression spends from the shared ledger; an allowance that ends
 * an admission before it is decided reports `limited`. */
const scanCarrierSpans = async (
  recognition: Recognition,
  reader: NuitkaRangeReader,
  spans: readonly CarrierSpan[],
): Promise<{
  candidates: NuitkaCarrierCandidate[];
  limited: NuitkaLocatorLimit | false;
  stoppedEarly: boolean;
}> => {
  const { image, ledger } = recognition;
  const candidates: NuitkaCarrierCandidate[] = [];
  const admittedRanges: AdmittedRange[] = [];
  let stoppedEarly = false;
  // Nested content sits strictly inside an admitted payload: a different
  // interpretation starting at the same offset is still examined.
  const nested = (hit: number): boolean =>
    admittedRanges.some(({ start, end }) => hit > start && hit < end);
  const limitedBy = (parameter: NuitkaLocatorLimit) => ({
    candidates: [],
    limited: parameter,
    stoppedEarly: false,
  });
  /** Admits the stream at `hit` and returns the allowance that ended the
   * admission undecided, or null when it was decided either way. */
  const admitStream = async (
    span: CarrierSpan,
    hit: number,
  ): Promise<NuitkaLocatorLimit | null> => {
    const magic = magicAt(image, hit);
    if (magic === undefined) return null;
    const candidate: NuitkaCarrierCandidate = {
      carrier: span.carrier,
      payloadOffset: hit,
      payloadLength: span.endOffset - hit,
      layout: "kax-kay-stream",
      magic,
      resourceId: null,
      certificateTableOffset: span.certificateTableOffset ?? null,
      machine: span.machine ?? null,
    };
    const admitted = await payloadSelfConsistent(recognition, candidate);
    if (ledger.stop !== null) return ledger.stop;
    if (admitted.ok) {
      candidates.push(candidate);
      if (admitted.payloadEnd !== null)
        admittedRanges.push({ start: hit, end: admitted.payloadEnd });
    }
    return null;
  };
  /** Admits a TOC payload at `hit` under the same rule as `admitStream`. */
  const admitToc = async (
    span: CarrierSpan,
    hit: number,
  ): Promise<NuitkaLocatorLimit | null> => {
    // A release head immediately behind a confirmed `KAYKAY!` prefix is
    // the same debug head read without its marker; the prefixed reading
    // owns the payload and the bare reading is not a second candidate.
    const behindDebugMarker =
      hit >= TOC_DEBUG_MAGIC.length &&
      image.subarray(hit - TOC_DEBUG_MAGIC.length, hit).equals(TOC_DEBUG_MAGIC);
    if (behindDebugMarker) return null;
    const admitted = tocAdmissionAt(recognition, hit, span.endOffset, true);
    if (ledger.stop !== null) return ledger.stop;
    if (admitted === undefined) return null;
    candidates.push({
      carrier: span.carrier,
      payloadOffset: hit,
      payloadLength: admitted.payloadLength,
      layout: "toc",
      magic: null,
      resourceId: null,
      certificateTableOffset: span.certificateTableOffset ?? null,
      machine: span.machine ?? null,
      toc: admitted.facts,
    });
    admittedRanges.push({ start: hit, end: hit + admitted.payloadLength });
    return null;
  };
  for (const span of spans) {
    if (candidates.length >= 2) {
      stoppedEarly = true;
      break;
    }
    const streamHits = new Set<number>();
    const tocHits = new Set<number>();
    let cursor = 0;
    let overlap: Buffer = Buffer.alloc(0);
    let limited = false;
    while (cursor < span.size) {
      const remaining = reader.budgetRemaining;
      if (remaining <= 0) {
        limited = true;
        break;
      }
      const window = Math.min(SCAN_WINDOW_BYTES, remaining, span.size - cursor);
      const bytes = reader.read(span.offset + cursor, window);
      if (bytes === undefined) {
        limited = true;
        break;
      }
      const view = Buffer.concat([overlap, bytes]);
      // Overlapping windows repeat a hit; a set keeps each offset once.
      const hitAt = (at: number): number =>
        span.offset + cursor - overlap.length + at;
      for (const magic of [KAX_MAGIC, KAY_MAGIC])
        for (
          let at = view.indexOf(magic);
          at >= 0;
          at = view.indexOf(magic, at + 1)
        )
          streamHits.add(hitAt(at));
      const debugAt = view.indexOf(TOC_DEBUG_MAGIC);
      if (debugAt >= 0) tocHits.add(hitAt(debugAt));
      for (let at = 0; at + U64_BYTES <= view.length; at += 1) {
        const bytesLeft =
          span.endOffset - span.offset - cursor + overlap.length - at;
        if (tocHeadPlausible(view, at, bytesLeft)) tocHits.add(hitAt(at));
      }
      cursor += window;
      overlap = bytes.subarray(Math.max(0, bytes.length - SCAN_OVERLAP_BYTES));
    }
    if (limited) return limitedBy("artifact_limits.nuitka.metadata_read_bytes");
    // Stream and TOC hits are admitted together in offset order, so an outer
    // payload is always admitted before a magic site inside its member
    // content is examined; at one offset the stream reading is tried first.
    const hits = [...new Set([...streamHits, ...tocHits])].sort(
      (left, right) => left - right,
    );
    for (const hit of hits) {
      if (candidates.length >= 2) {
        stoppedEarly = true;
        break;
      }
      if (nested(hit)) continue;
      const streamStop = streamHits.has(hit)
        ? await admitStream(span, hit)
        : null;
      if (streamStop !== null) return limitedBy(streamStop);
      if (candidates.length >= 2) {
        stoppedEarly = true;
        break;
      }
      const tocStop = tocHits.has(hit) ? await admitToc(span, hit) : null;
      if (tocStop !== null) return limitedBy(tocStop);
    }
  }
  return { candidates, limited: false, stoppedEarly };
};

/** Resource candidate from `RT_RCDATA/27`: the payload sits at the resource
 * data entry and a trailing u64 equal to size-8 describes itself, so it is
 * not payload. */
const resourceCandidate = (
  recognition: Recognition,
  reader: NuitkaRangeReader,
): {
  candidate?: NuitkaCarrierCandidate;
  limited: boolean | NuitkaLocatorLimit;
} => {
  const { image, ledger } = recognition;
  const resource = peResourceDataSpan(
    image,
    reader,
    RESOURCE_ID_NUITKA_PAYLOAD,
  );
  if (resource.limited) return { limited: true };
  const span = resource.span;
  if (span === undefined) return { limited: false };
  const offset = span.offset;
  const magic = magicAt(image, offset);
  let length = span.size;
  if (length > RESOURCE_TRAILER_BYTES) {
    const trailer = new BinaryReader(image, true, "nuitka").word(
      offset + length - RESOURCE_TRAILER_BYTES,
      64,
    );
    if (trailer === BigInt(length - RESOURCE_TRAILER_BYTES))
      length -= RESOURCE_TRAILER_BYTES;
  }
  if (magic === undefined) {
    // A resource payload without stream magic can still be a TOC payload;
    // the body accounting admits it or nothing. The
    // resource is a closed carrier: the accounted payload end must equal
    // the resource end, otherwise the resource size contradicts the
    // payload and nothing is admitted.
    const admitted = tocAdmissionAt(recognition, offset, offset + length, true);
    if (ledger.stop !== null) return { limited: ledger.stop };
    return admitted === undefined || admitted.payloadLength !== length
      ? { limited: false }
      : {
          candidate: {
            carrier: "pe-resource",
            payloadOffset: offset,
            payloadLength: admitted.payloadLength,
            layout: "toc",
            magic: null,
            resourceId: RESOURCE_ID_NUITKA_PAYLOAD,
            certificateTableOffset: null,
            machine: resource.machine,
            toc: admitted.facts,
          },
          limited: false,
        };
  }
  return {
    candidate: {
      carrier: "pe-resource",
      payloadOffset: offset,
      payloadLength: length,
      layout: "kax-kay-stream",
      magic,
      resourceId: RESOURCE_ID_NUITKA_PAYLOAD,
      certificateTableOffset: null,
      machine: resource.machine,
    },
    limited: false,
  };
};

/** Certificate-table facts from the PE security directory:
 * a valid declared table bounds the overlay end at `offset`; a declared but
 * invalid one (misaligned, out of range, or lying about its extent) falls
 * back to the physical file end and is reported as a limitation. The
 * certificate content itself is never validated. The entry words are read
 * directly from the optional-header directory slot: the declared directory
 * count may omit entry 4 while the bytes are still present and bounded. */
const peCertificateTable = (
  image: Buffer,
  reader: NuitkaRangeReader,
  headers: ReturnType<typeof readPeImageHeaders>,
): { offset: number | null; limitation: string | null } => {
  const entryAt =
    headers.optionalHeaderOffset +
    headers.directoryOffset +
    CERTIFICATE_DIRECTORY_INDEX * CERTIFICATE_ALIGN;
  const entry = reader.read(entryAt, CERTIFICATE_ALIGN * 2);
  if (entry === null || entry === undefined)
    return { offset: null, limitation: null };
  const words = new BinaryReader(entry, true, "pe");
  const address = words.u32(0);
  const size = words.u32(4);
  if (address === 0 && size === 0) return { offset: null, limitation: null };
  const valid =
    address > 0 &&
    address % CERTIFICATE_ALIGN === 0 &&
    address >= headers.headerSize &&
    address <= image.length &&
    size <= image.length - address;
  if (valid) return { offset: address, limitation: null };
  return {
    offset: null,
    limitation:
      "The PE security directory declares a certificate table but its range is invalid; the payload end falls back to the physical file end.",
  };
};

const peSectionSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
  headers: ReturnType<typeof readPeImageHeaders>,
): { spans: CarrierSpan[]; limitations: readonly string[] } => {
  const certificate = peCertificateTable(image, reader, headers);
  const sections = peFileBackedSectionSpans(image, reader, headers);
  if (sections === undefined) return { spans: [], limitations: [] };
  const spans: CarrierSpan[] = sections.map((section) => ({
    carrier:
      certificate.offset !== null ? "pe-certificate-overlay" : "pe-section",
    offset: section.offset,
    size: section.size,
    // A valid certificate table ends the overlay strictly before the
    // certificates; otherwise the payload may run to the file end.
    endOffset:
      certificate.offset !== null
        ? Math.min(section.endOffset, certificate.offset)
        : section.endOffset,
    ...(certificate.offset === null
      ? {}
      : { certificateTableOffset: certificate.offset }),
    machine: headers.machine,
  }));
  return {
    spans,
    limitations:
      certificate.limitation === null ? [] : [certificate.limitation],
  };
};

/** ELF `.rodata` spans from the section table. The section-start prefix
 * means the magic is not at the section origin and the payload offset follows
 * the prefix length, never an architecture value. */
const elfCarrierSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
): { spans: CarrierSpan[]; limited: boolean } => {
  const { spans, limited } = elfNamedSectionSpans(
    image,
    reader,
    ELF_CARRIER_SECTIONS,
  );
  return {
    spans: spans.map((span) => ({
      carrier: "elf-section",
      offset: span.offset,
      size: span.size,
      endOffset: span.endOffset,
      // Recorded only; admission never consults it.
      ...(span.machine === null ? {} : { machine: span.machine }),
    })),
    limited,
  };
};

/** `__const` spans of one thin Mach-O slice. Offsets are slice-relative in
 * the container, so fat containers add their own slice base. */
const machoCarrierSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
  slice: { readonly offset: number; readonly size: number },
): { spans: CarrierSpan[]; limited: boolean } => {
  const { spans, limited } = machoNamedSectionSpans(
    image,
    reader,
    slice,
    MACHO_CARRIER_SECTIONS,
  );
  return {
    spans: spans.map((span) => ({
      carrier: "macho-section",
      offset: span.offset,
      size: span.size,
      endOffset: span.endOffset,
    })),
    limited,
  };
};

/** The appended-tail candidate from the self-describing trailing u64: the
 * trailer names the payload length and the payload sits immediately before
 * it; a trailer that overruns the file start is rejected. `undefined` when
 * the file end describes no payload; `limited` names the allowance that
 * ended the admission before it was decided. */
const appendedTailCandidate = async (
  recognition: Recognition,
  reader: NuitkaRangeReader,
): Promise<
  | { candidate: NuitkaCarrierCandidate; limited: false }
  | { candidate?: undefined; limited: NuitkaLocatorLimit }
  | undefined
> => {
  const { image, ledger } = recognition;
  if (image.length <= U64_BYTES) return undefined;
  const trailer = reader.read(image.length - U64_BYTES, U64_BYTES);
  // An unreadable trailer says nothing about the tail: the read budget, not
  // the bytes, ended the examination.
  if (trailer === undefined)
    return { limited: "artifact_limits.nuitka.metadata_read_bytes" };
  const declared = new BinaryReader(trailer, true, "nuitka").word(0, 64);
  if (declared > BigInt(image.length - U64_BYTES)) return undefined;
  const length = Number(declared);
  const offset = image.length - U64_BYTES - length;
  if (offset < 0 || length <= 0) return undefined;
  const magic = magicAt(image, offset);
  if (magic !== undefined) {
    const candidate: NuitkaCarrierCandidate = {
      carrier: "appended-tail",
      payloadOffset: offset,
      payloadLength: length,
      layout: "kax-kay-stream",
      magic,
      resourceId: null,
      certificateTableOffset: null,
      machine: null,
    };
    const admitted = await payloadSelfConsistent(recognition, candidate);
    if (ledger.stop !== null) return { limited: ledger.stop };
    return admitted.ok ? { candidate, limited: false } : undefined;
  }
  // No stream magic: the self-describing tail can still carry a TOC payload.
  // The trailer is the carrier's only evidence, so the accounted payload end
  // must equal the declared length exactly (5.1.3.1); a mismatch means the
  // trailer does not describe this payload.
  const admitted = tocAdmissionAt(recognition, offset, offset + length, true);
  if (ledger.stop !== null) return { limited: ledger.stop };
  if (admitted === undefined || admitted.payloadLength !== length)
    return undefined;
  return {
    candidate: {
      carrier: "appended-tail",
      payloadOffset: offset,
      payloadLength: admitted.payloadLength,
      layout: "toc",
      magic: null,
      resourceId: null,
      certificateTableOffset: null,
      machine: null,
      toc: admitted.facts,
    },
    limited: false,
  };
};

const APPENDED_TAIL_CONFLICT_LIMITATION =
  "A self-describing appended tail behind the native image holds a second self-consistent Nuitka payload; both carriers are reported and neither is chosen.";

/** Joins the appended-tail candidate with the verdict of the native spans.
 * The trailer is examined for every container, a recognized PE, ELF or
 * Mach-O image included: a payload appended behind such an image lies
 * outside every declared section and only the trailer describes it. A tail
 * that starts inside a candidate's payload range is that same payload (the
 * last section often runs to the file end and includes the trailer) or its
 * member content, so it is not a second carrier; any other self-consistent
 * tail is a second carrier and therefore a conflict. */
const withAppendedTail = (
  reader: NuitkaRangeReader,
  ledger: RecognitionLedger,
  located: NuitkaCarrierLocation,
  tail: Awaited<ReturnType<typeof appendedTailCandidate>>,
): NuitkaCarrierLocation => {
  // Every decompression, the tail's included, is already on the ledger.
  const withLedger = (
    location: Exclude<NuitkaCarrierLocation, { status: "limited" }>,
  ): NuitkaCarrierLocation =>
    location.status === "absent"
      ? location
      : { ...location, expandedBytesUsed: ledger.expandedUsed };
  if (located.status === "limited") return located;
  if (tail === undefined) return withLedger(located);
  if (tail.limited) return limitedLocation(reader, tail.limited);
  const { candidate } = tail;
  if (located.status === "absent")
    return {
      status: "located",
      candidates: [candidate],
      readBytes: reader.readBytes,
      expandedBytesUsed: ledger.expandedUsed,
    };
  const samePayload = located.candidates.some(
    (other) =>
      candidate.payloadOffset >= other.payloadOffset &&
      candidate.payloadOffset < other.payloadOffset + other.payloadLength,
  );
  if (samePayload) return withLedger(located);
  return {
    status: "conflict",
    candidates: [...located.candidates, candidate],
    readBytes: reader.readBytes,
    expandedBytesUsed: ledger.expandedUsed,
    limitations: [
      ...(located.limitations ?? []),
      APPENDED_TAIL_CONFLICT_LIMITATION,
    ],
    ...(located.status === "conflict" && located.stoppedEarly
      ? { stoppedEarly: true as const }
      : {}),
  };
};

type SpanScan = Awaited<ReturnType<typeof scanCarrierSpans>>;

/** One located/conflict/absent verdict from per-slice scans; fat slices are
 * independent, so one self-consistent candidate per slice may coexist in a
 * single `located` set, while a slice with several candidates stays a
 * conflict. */
const mergeSpanScans = (
  reader: NuitkaRangeReader,
  ledger: RecognitionLedger,
  scans: readonly { scan: SpanScan; limitations?: readonly string[] }[],
): NuitkaCarrierLocation => {
  for (const { scan } of scans)
    if (scan.limited !== false) return limitedLocation(reader, scan.limited);
  const candidates = scans.flatMap(({ scan }) => scan.candidates);
  const expandedBytesUsed = ledger.expandedUsed;
  const limitations = scans.flatMap(({ limitations }) => limitations ?? []);
  const stoppedEarly = scans.some(({ scan }) => scan.stoppedEarly);
  if (stoppedEarly) limitations.push(CONFLICT_STOP_LIMITATION);
  const withFacts = (
    location:
      | Extract<NuitkaCarrierLocation, { status: "located" }>
      | Extract<NuitkaCarrierLocation, { status: "conflict" }>,
  ): NuitkaCarrierLocation =>
    limitations.length === 0 ? location : { ...location, limitations };
  if (scans.some(({ scan }) => scan.candidates.length > 1))
    return withFacts({
      status: "conflict",
      candidates,
      readBytes: reader.readBytes,
      expandedBytesUsed,
      ...(stoppedEarly ? { stoppedEarly: true as const } : {}),
    });
  if (candidates.length >= 1) {
    // Fat slices are independent carriers; the classifier admits the first,
    // so the others must be named rather than read as absent.
    const fatLimitations =
      candidates.length > 1
        ? [
            `The container carries ${candidates.length} independent self-consistent Nuitka carriers at offsets ${candidates.map((candidate) => candidate.payloadOffset).join(", ")}; each slice is inventoried separately.`,
          ]
        : [];
    return withFacts({
      status: "located",
      candidates,
      readBytes: reader.readBytes,
      expandedBytesUsed,
      ...(fatLimitations.length === 0 ? {} : { limitations: fatLimitations }),
    });
  }
  return { status: "absent" };
};

const locatePeCarriers = async (
  recognition: Recognition,
  reader: NuitkaRangeReader,
): Promise<NuitkaCarrierLocation> => {
  const { image, ledger } = recognition;
  let headers: ReturnType<typeof readPeImageHeaders>;
  try {
    headers = readPeImageHeaders(image);
  } catch (cause) {
    if (cause instanceof ParseFailureError) return { status: "absent" };
    throw cause;
  }
  reader.account(headers.headerSize);
  const resource = resourceCandidate(recognition, reader);
  if (resource.limited !== false)
    return limitedLocation(
      reader,
      resource.limited === true ? undefined : resource.limited,
    );
  const { spans, limitations: certificateLimitations } = peSectionSpans(
    image,
    reader,
    headers,
  );
  const sections = await scanCarrierSpans(recognition, reader, spans);
  if (sections.limited !== false)
    return limitedLocation(reader, sections.limited);
  // Ambiguity gating: a resource 27
  // candidate is preferred only while no section candidate also parses;
  // both self-consistent at once is a conflict, never a scored choice.
  const candidates: NuitkaCarrierCandidate[] = [];
  if (resource.candidate !== undefined) {
    const admitted = await payloadSelfConsistent(
      recognition,
      resource.candidate,
    );
    if (ledger.stop !== null) return limitedLocation(reader, ledger.stop);
    if (admitted.ok) candidates.push(resource.candidate);
  }
  candidates.push(...sections.candidates);
  const common = {
    candidates,
    readBytes: reader.readBytes,
    expandedBytesUsed: ledger.expandedUsed,
  };
  const limitations = [
    ...certificateLimitations,
    ...(sections.stoppedEarly ? [CONFLICT_STOP_LIMITATION] : []),
  ];
  let located: NuitkaCarrierLocation;
  if (candidates.length > 1)
    located = {
      status: "conflict",
      ...common,
      ...(limitations.length === 0 ? {} : { limitations }),
      ...(sections.stoppedEarly ? { stoppedEarly: true as const } : {}),
    };
  else if (candidates.length === 1)
    located =
      limitations.length === 0
        ? { status: "located", ...common }
        : { status: "located", ...common, limitations };
  else located = { status: "absent" };
  const tail = await appendedTailCandidate(recognition, reader);
  return withAppendedTail(reader, recognition.ledger, located, tail);
};

const locateElfCarriers = async (
  recognition: Recognition,
  reader: NuitkaRangeReader,
): Promise<NuitkaCarrierLocation> => {
  const { spans, limited } = elfCarrierSpans(recognition.image, reader);
  if (limited) return limitedLocation(reader);
  const scan = await scanCarrierSpans(recognition, reader, spans);
  const located = mergeSpanScans(reader, recognition.ledger, [{ scan }]);
  const tail = await appendedTailCandidate(recognition, reader);
  return withAppendedTail(reader, recognition.ledger, located, tail);
};

/** Thin or fat Mach-O location; each fat slice is admitted independently
 * against its own declared range. */
const MACHO_CPU_NAMES: ReadonlyMap<number, string> = new Map([
  [0x01000007, "x86_64"],
  [0x0100000c, "arm64"],
  [0x0200000c, "arm64_32"],
]);
const ARM64_CPU_TYPE = 0x0100000c;
/** `arm64e` is an ARM64 type with this subtype, not a CPU type of its own. */
const ARM64E_CPU_SUBTYPE = 2;

/** Slice names for a fat container. The CPU type names the slice and the
 * subtype is added where the type alone would give two slices of one
 * container the same name (an `arm64` and an `arm64e` slice); duplicate
 * slices are told apart by index so member paths never collide. A thin
 * image has no slice names. */
const machoSliceNames = (
  slices: readonly {
    readonly offset: number;
    readonly size: number;
    readonly cpuType?: number;
    readonly cpuSubtype?: number;
  }[],
): (string | undefined)[] => {
  if (slices.length <= 1 && slices[0]?.cpuType === undefined)
    return slices.map(() => undefined);
  const named = slices.map((slice) => {
    const cpuType = slice.cpuType;
    if (cpuType === undefined) return undefined;
    const cpuName =
      MACHO_CPU_NAMES.get(cpuType) ?? `cpu-${(cpuType >>> 0).toString(16)}`;
    if (cpuType !== ARM64_CPU_TYPE || slice.cpuSubtype === undefined)
      return cpuName;
    // Capability bits live in the high byte of the subtype; only the subtype
    // itself names the slice.
    const subtype = slice.cpuSubtype & 0x00ffffff;
    if (subtype === 0) return cpuName;
    return subtype === ARM64E_CPU_SUBTYPE
      ? "arm64e"
      : `${cpuName}-${subtype.toString(16)}`;
  });
  const seen = new Set<string>();
  return named.map((name, index) => {
    if (name === undefined) return undefined;
    const unique = seen.has(name) ? `${name}-${index}` : name;
    seen.add(name);
    return unique;
  });
};

const locateMachoCarriers = async (
  recognition: Recognition,
  reader: NuitkaRangeReader,
  slices: readonly {
    readonly offset: number;
    readonly size: number;
    readonly cpuType?: number;
    readonly cpuSubtype?: number;
  }[],
): Promise<NuitkaCarrierLocation> => {
  const { image, ledger } = recognition;
  const scans: { scan: SpanScan }[] = [];
  // A fat container owns one independent carrier per slice; the slice name
  // keeps those carriers distinct through recognition and inventory.
  const names = machoSliceNames(slices);
  for (const [index, slice] of slices.entries()) {
    const { spans, limited } = machoCarrierSpans(image, reader, slice);
    if (limited) return limitedLocation(reader);
    const scan = await scanCarrierSpans(recognition, reader, spans);
    const sliceName = names[index];
    scans.push({
      scan:
        sliceName === undefined
          ? scan
          : {
              ...scan,
              candidates: scan.candidates.map(
                (candidate): NuitkaCarrierCandidate => ({
                  ...candidate,
                  sliceName,
                }),
              ),
            },
    });
  }
  const located = mergeSpanScans(reader, ledger, scans);
  // A fat container ends with its last slice; a payload appended behind the
  // container is described only by the trailer.
  const tail = await appendedTailCandidate(recognition, reader);
  return withAppendedTail(reader, ledger, located, tail);
};

/** Locates Nuitka KAX/KAY carrier candidates in any supported container. */
export const locateNuitkaCarriers = async (
  image: Buffer,
  options?: NuitkaCarrierLocatorOptions,
  signal?: AbortSignal,
): Promise<NuitkaCarrierLocation> =>
  withTypedCancellation(signal, () => locateCarriers(image, options, signal));

const locateCarriers = async (
  image: Buffer,
  options?: NuitkaCarrierLocatorOptions,
  signal?: AbortSignal,
): Promise<NuitkaCarrierLocation> => {
  const reader = new NuitkaRangeReader(
    image,
    options?.metadataReadBytes ?? DEFAULT_METADATA_READ_BYTES,
  );
  const recognition: Recognition = {
    image,
    ledger: beginRecognition(options),
    signal,
  };
  const { ledger } = recognition;
  const container = nativeContainerOf(image);
  switch (container.kind) {
    case "pe":
      return locatePeCarriers(recognition, reader);
    case "elf":
      return locateElfCarriers(recognition, reader);
    case "macho":
      return locateMachoCarriers(recognition, reader, [
        { offset: 0, size: image.length },
      ]);
    case "fat-macho":
      reader.account(container.tableEnd);
      return locateMachoCarriers(recognition, reader, container.slices);
    default:
      return withAppendedTail(
        reader,
        ledger,
        { status: "absent" },
        await appendedTailCandidate(recognition, reader),
      );
  }
};
