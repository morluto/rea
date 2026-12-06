/** Constants blob locator: identifies the legacy `RT_RCDATA/3`
 * `[u32 crc32][u32 size]` blob — only when the resource directory actually
 * contains type 10 / ID 3 — and the headerless incbin chunk stream behind
 * a `.bytecode\0` anchor scanned inside bounded carrier sections (PE
 * `.rdata`-style sections, ELF `.rodata`, Mach-O `__const`).
 *
 * Identification validates the header/anchor and walks the chunk records;
 * the CRC check and chunk-stream decoding stay in the module decoder.
 * Nuitka writes its records sorted, so `.bytecode` is the first chunk and
 * the anchor is the blob start, but it writes no terminator: the chain is
 * walked until the bytes stop being a record and the blob ends at the
 * last record parsed. The anchor alone never carves: its record must hold
 * a value count and an end tag and its part must close with the value end
 * tag. Scanned and walked bytes count against `metadata_read_bytes`; a
 * budget that cannot reach the section end reports `unknown` instead of
 * `absent`, because a cut-short walk cannot tell a blob end from a record
 * continuing past the cap. No unbounded section/raw CRC scan is ever
 * performed. A CRC mismatch combined with an unreadable first chunk, a
 * header size that matches the resource and at least 16 bytes of opaque
 * region identifies the commercial data-hiding marker; its content is
 * never published or decrypted. Any other resource without a verifiable
 * first chunk record is a format failure.
 */
import { crc32 } from "node:zlib";

import {
  BinaryFormatFailure,
  BinaryReader,
} from "../../domain/binaryContainer.js";
import { readPeImage } from "../../domain/native/peImage.js";
import {
  NUITKA_BYTECODE_CHUNK_NAME,
  NUITKA_CONSTANTS_ANCHOR,
  NUITKA_CONSTANTS_CHUNK_NAME_LIMIT,
  NUITKA_CONSTANTS_HEADER_SIZE,
  NUITKA_CONSTANTS_MIN_PART_SIZE,
  NUITKA_CONSTANTS_RESOURCE_ID,
  NUITKA_CONST_TAG,
  NUITKA_PROTECTION_DIGEST_BYTES,
} from "../../domain/nuitka/NuitkaWireFormat.js";
import {
  elfNamedSectionSpans,
  machoNamedSectionSpans,
  nativeContainerOf,
  peFileBackedSectionSpans,
  peResourceDataSpan,
} from "./NuitkaContainerSpans.js";
import { NuitkaRangeReader } from "./NuitkaRangeReader.js";
import type {
  NuitkaConstantsBlobLocation,
  NuitkaLocatedConstantsBlob,
} from "./NuitkaConstantsBlobProbe.js";

const DEFAULT_METADATA_READ_BYTES = 64 * 1024 * 1024;
const SCAN_WINDOW_BYTES = 4096;
// The overlap must cover the anchor token so a hit crossing a window
// boundary is still seen whole.
const SCAN_OVERLAP_BYTES = NUITKA_CONSTANTS_ANCHOR.length - 1;
const RESOURCE_ID_CONSTANTS_BLOB = NUITKA_CONSTANTS_RESOURCE_ID;
// Headerless incbin targets: PE file-backed sections other
// than the resource directory, ELF `.rodata`, Mach-O `__const`.
const ELF_ANCHOR_SECTIONS: readonly string[] = [".rodata"];
const MACHO_ANCHOR_SECTIONS: readonly string[] = ["__const"];
const BUDGET_LIMIT_PARAMETER = "artifact_limits.nuitka.metadata_read_bytes";

/** A byte range in which the anchor may be scanned; bounded by the owning
 * structure so no unbounded raw scan exists. */
interface AnchorSpan {
  readonly offset: number;
  readonly size: number;
  readonly endOffset: number;
}

interface BlobSpan {
  readonly offset: number;
  readonly endOffset: number;
}

/** Result of walking chunk records: either the range was used up, or the
 * bytes stopped being a record at `endOffset` for `stopReason`. */
type StreamWalk =
  | {
      readonly chunkCount: number;
      readonly endOffset: number;
      readonly reachedEnd: true;
    }
  | {
      readonly chunkCount: number;
      readonly endOffset: number;
      readonly reachedEnd: false;
      /** The walk ran out of walk allowance, so the bytes at `endOffset`
       * were never examined; any other stop proved they are not a record. */
      readonly stoppedByAllowance: boolean;
      readonly stopReason: string;
    };

const budgetUnknown = (): NuitkaConstantsBlobLocation => ({
  kind: "unknown",
  limitations: [
    `The ${BUDGET_LIMIT_PARAMETER} budget stopped the constants blob identification.`,
  ],
});

/** Total chunk-stream bytes walked across every anchor of one image. Each
 * rejected anchor re-walks the records after it, so an image with N anchors
 * costs a quadratic number of record visits unless the walks share a bound.
 * The bound is the caller's `metadata_read_bytes`, so raising that parameter
 * admits a larger blob, capped at the image size: past that point every walk
 * is re-examining bytes another anchor already covered. */
/** The remaining cross-anchor walk bytes; fat slices share one allowance. */
interface AnchorWalkAllowance {
  remaining: number;
  /** The allowance both bounds produced, reported when it stops the walk. */
  readonly total: number;
}

const anchorWalkUnknown = (allowance: number): NuitkaConstantsBlobLocation => ({
  kind: "unknown",
  limitations: [
    `The chunk-stream walks behind the constants anchors reached the cross-anchor walk allowance of ${allowance} bytes (the smaller of artifact_limits.nuitka.metadata_read_bytes and the image size); each rejected anchor re-walks the records after it, so the walk stopped and the blob boundary stays unknown. Raise artifact_limits.nuitka.metadata_read_bytes if it is the smaller bound.`,
  ],
});

/** First chunk name at `at`; `null` when no bounded non-empty NUL-terminated
 * name can be read (immediate terminator, missing NUL, or over-limit). */
const chunkNameAt = (bytes: Buffer, at: number, end: number): string | null => {
  if (at >= end) return null;
  const nul = bytes.indexOf(0, at);
  if (nul <= at || nul >= end || nul - at > NUITKA_CONSTANTS_CHUNK_NAME_LIMIT)
    return null;
  return bytes.toString("utf8", at, nul);
};

/**
 * Consecutive `[name NUL][u32 size][part]` records from `start` towards
 * `end`, the empty `__constants` name included. Nuitka writes no
 * terminator, so the walk stops where the bytes stop being a record: an
 * unbounded or NUL-less name, a part smaller than a value count plus an
 * end tag, or a part that leaves the range.
 *
 * `allowance` bounds the work, never the interpretation: whether the bytes at
 * the cursor are a record is always decided against the whole range ending at
 * `end`, so a valid blob is still recognized when the allowance covers the
 * blob but not the section behind it. Running out of allowance is reported
 * separately, because then the bytes at the cursor were never examined.
 */
const walkChunkStream = (
  bytes: Buffer,
  start: number,
  end: number,
  allowance: number,
): StreamWalk => {
  let cursor = start;
  let records = 0;
  const stop = (stopReason: string): StreamWalk => ({
    chunkCount: records,
    endOffset: cursor,
    reachedEnd: false,
    stoppedByAllowance: false,
    stopReason,
  });
  for (;;) {
    if (cursor >= end)
      return {
        chunkCount: records,
        endOffset: cursor,
        reachedEnd: true,
      };
    if (cursor - start >= allowance)
      return {
        chunkCount: records,
        endOffset: cursor,
        reachedEnd: false,
        stoppedByAllowance: true,
        stopReason: `The chunk stream walk at offset ${cursor} reached its ${allowance}-byte walk allowance.`,
      };
    // A name past the limit is not a record, so the NUL search never looks
    // further than that limit; an unbounded search would itself be a walk.
    const searchEnd = Math.min(
      end,
      cursor + NUITKA_CONSTANTS_CHUNK_NAME_LIMIT + 1,
    );
    const found = bytes.subarray(cursor, searchEnd).indexOf(0);
    if (found < 0) {
      if (searchEnd - cursor > NUITKA_CONSTANTS_CHUNK_NAME_LIMIT)
        return stop(
          `The chunk name at offset ${cursor} exceeds the ${NUITKA_CONSTANTS_CHUNK_NAME_LIMIT}-byte name limit.`,
        );
      return stop(
        `The chunk name at offset ${cursor} has no NUL terminator inside the section.`,
      );
    }
    const nul = cursor + found;
    const name = bytes.toString("utf8", cursor, nul);
    const sizeAt = nul + 1;
    if (end - sizeAt < 4)
      return stop(
        `The chunk "${name}" at offset ${cursor} is truncated before its u32 size field.`,
      );
    const size = new BinaryReader(bytes, true, "nuitka").u32(sizeAt);
    const partAt = sizeAt + 4;
    if (size < NUITKA_CONSTANTS_MIN_PART_SIZE)
      return stop(
        `The chunk "${name}" at offset ${cursor} declares ${size} bytes, less than a value count and an end tag.`,
      );
    if (size > end - partAt)
      return stop(
        `The chunk "${name}" at offset ${cursor} declares ${size} bytes but only ${end - partAt} remain inside the section.`,
      );
    // A record is admitted only whole: a part the allowance cuts in two
    // proves nothing about where the blob ends, so the walk stops there
    // instead of claiming a boundary it never examined.
    if (partAt + size - start > allowance)
      return {
        chunkCount: records,
        endOffset: cursor,
        reachedEnd: false,
        stoppedByAllowance: true,
        stopReason: `The chunk "${name}" at offset ${cursor} extends past the ${allowance}-byte walk allowance.`,
      };
    records += 1;
    cursor = partAt + size;
  }
};

/** Cursor walk to the `RT_RCDATA/3` data entry: the legacy header is parsed
 * only when the resource actually exists. */
const resource3Span = (
  image: Buffer,
  reader: NuitkaRangeReader,
): { span?: BlobSpan; limited: boolean } => {
  const resource = peResourceDataSpan(
    image,
    reader,
    RESOURCE_ID_CONSTANTS_BLOB,
  );
  if (resource.limited) return { limited: true };
  const span = resource.span;
  return span === undefined
    ? { limited: false }
    : {
        span: { offset: span.offset, endOffset: span.endOffset },
        limited: false,
      };
};

/** Legacy header identification: the header, the CRC of the
 * bounded body, and the first chunk record. The CRC is computed here — over
 * the resource-bounded body only — because the mismatch-vs-marker
 * distinction decides protection; the authoritative full verification
 * still belongs to the decode stage. */
const locateResourceBlob = (
  image: Buffer,
  reader: NuitkaRangeReader,
  span: BlobSpan,
): NuitkaConstantsBlobLocation => {
  if (span.endOffset - span.offset < NUITKA_CONSTANTS_HEADER_SIZE)
    return {
      kind: "format-failure",
      reason: `The RT_RCDATA/${RESOURCE_ID_CONSTANTS_BLOB} resource at offset ${span.offset} is smaller than the ${NUITKA_CONSTANTS_HEADER_SIZE}-byte legacy constants header.`,
      limitations: [],
    };
  const header = reader.read(span.offset, NUITKA_CONSTANTS_HEADER_SIZE);
  if (header === undefined) return budgetUnknown();
  const headerWords = new BinaryReader(header, true, "nuitka");
  const declaredCrc32 = headerWords.u32(0);
  const declaredSize = headerWords.u32(4);
  const blobOffset = span.offset + NUITKA_CONSTANTS_HEADER_SIZE;
  const bodyLength = span.endOffset - blobOffset;
  const headerLengthMatches = declaredSize === bodyLength;
  reader.account(bodyLength);
  // The body span is bounded by the resource data entry, so the CRC cost
  // stays inside the identified blob; no unbounded bytes are touched.
  const crcMatches =
    crc32(image.subarray(blobOffset, span.endOffset)) === declaredCrc32;
  const firstChunkName = chunkNameAt(image, blobOffset, span.endOffset);
  const chunkRecordHolds =
    firstChunkName !== null &&
    walkChunkStream(
      image,
      blobOffset,
      span.endOffset,
      span.endOffset - blobOffset,
    ).chunkCount > 0 &&
    anchorPartClosesValueList(image, blobOffset);
  const limitations: string[] = [];
  const commercialMarker =
    crcMatches === false &&
    headerLengthMatches &&
    firstChunkName === null &&
    bodyLength >= NUITKA_PROTECTION_DIGEST_BYTES;
  if (commercialMarker)
    limitations.push(
      "A commercial data-hiding marker was identified: the header CRC32 mismatches and an opaque digest region follows the header; the content is never published or decrypted.",
    );
  if (!crcMatches)
    limitations.push(
      `The declared blob CRC32 ${declaredCrc32} does not match the resource body; integrity stays unverified.`,
    );
  if (!headerLengthMatches)
    limitations.push(
      `The declared constants size ${declaredSize} contradicts the resource body length ${bodyLength}; the blob boundary stays at the resource end.`,
    );
  if (!commercialMarker && !chunkRecordHolds)
    return {
      kind: "format-failure",
      reason: `No verifiable chunk record follows the legacy constants header at offset ${blobOffset}.`,
      limitations,
    };
  const located: NuitkaLocatedConstantsBlob = {
    kind: "located",
    source: "pe-resource-3",
    headerOffset: span.offset,
    blobOffset,
    blobEnd: span.endOffset,
    declaredSize,
    declaredCrc32,
    crcMatches,
    headerLengthMatches,
    firstChunkName: firstChunkName ?? "",
    protection: commercialMarker
      ? "commercial-data-hiding"
      : crcMatches && headerLengthMatches
        ? "open-source"
        : "unknown",
    limitations,
  };
  return located;
};

const anchorHits = (
  image: Buffer,
  reader: NuitkaRangeReader,
  span: AnchorSpan,
): { hits: number[]; limited: boolean } => {
  const hits: number[] = [];
  let cursor = 0;
  let overlap: Buffer = Buffer.alloc(0);
  while (cursor < span.size) {
    if (reader.budgetRemaining <= 0) return { hits, limited: true };
    const window = Math.min(
      SCAN_WINDOW_BYTES,
      reader.budgetRemaining,
      span.size - cursor,
    );
    const bytes = reader.read(span.offset + cursor, window);
    if (bytes === undefined) return { hits, limited: true };
    const view = Buffer.concat([overlap, bytes]);
    let at = view.indexOf(NUITKA_CONSTANTS_ANCHOR);
    while (at >= 0) {
      hits.push(span.offset + cursor - overlap.length + at);
      at = view.indexOf(NUITKA_CONSTANTS_ANCHOR, at + 1);
    }
    cursor += window;
    overlap = bytes.subarray(Math.max(0, bytes.length - SCAN_OVERLAP_BYTES));
  }
  return { hits, limited: false };
};

/** The anchor record is the one the identification rests on, so its part
 * must also close with the value end tag that ends every
 * `_writeConstantStream` part. Only called once the walk accepted the
 * record's size. */
const anchorPartClosesValueList = (
  bytes: Buffer,
  anchorOffset: number,
): boolean => {
  const sizeAt = anchorOffset + NUITKA_CONSTANTS_ANCHOR.length;
  const size = new BinaryReader(bytes, true, "nuitka").u32(sizeAt);
  return bytes[sizeAt + 4 + size - 1] === NUITKA_CONST_TAG.end;
};

/**
 * Headerless incbin identification. Nuitka writes its chunks sorted, so
 * the `.bytecode` anchor is the blob start; the blob ends at the last
 * record parsed before the carrier's other bytes. A walk the budget cuts
 * short cannot tell a blob end from a record continuing past the cap and
 * stays undecided (`capped`).
 */
const locateHeaderlessBlob = (
  image: Buffer,
  reader: NuitkaRangeReader,
  span: AnchorSpan,
  anchorOffset: number,
  walkAllowance: number,
): {
  located?: NuitkaConstantsBlobLocation;
  failure?: NuitkaConstantsBlobLocation;
  capped?: boolean;
  /** The cap was the cross-anchor walk allowance, not the read budget. */
  walkLimited?: boolean;
  /** Chunk-stream bytes this anchor walked, charged to the shared allowance. */
  walkedBytes: number;
} => {
  const readRemaining = reader.budgetRemaining;
  const allowance = Math.min(walkAllowance, readRemaining);
  const walk = walkChunkStream(image, anchorOffset, span.endOffset, allowance);
  // Only the bytes actually examined are charged: a walk that stops at the
  // first non-record byte has proved the blob end without reading to the cap.
  const walkedBytes = walk.endOffset - anchorOffset;
  reader.account(walkedBytes);
  // Running out of allowance leaves the bytes at the cursor unexamined, so a
  // record may continue past them. Any other stop already proved the blob
  // boundary, however much of the section lies beyond it.
  if (!walk.reachedEnd && walk.stoppedByAllowance)
    return {
      capped: true,
      walkLimited: walkAllowance <= readRemaining,
      walkedBytes,
    };
  if (!walk.reachedEnd && walk.chunkCount === 0)
    return {
      walkedBytes,
      failure: {
        kind: "format-failure",
        reason: `${walk.stopReason} The anchor at offset ${anchorOffset} does not start a chunk record.`,
        limitations: [
          "The chunk stream behind the anchor cannot start; no blob boundary is carved past the anchor.",
        ],
      },
    };
  if (!anchorPartClosesValueList(image, anchorOffset))
    return {
      walkedBytes,
      failure: {
        kind: "format-failure",
        reason: `The ${NUITKA_BYTECODE_CHUNK_NAME} chunk at offset ${anchorOffset} does not end with the constants value end tag; the anchor does not identify a constants blob.`,
        limitations: [
          "The chunk stream behind the anchor cannot start; no blob boundary is carved past the anchor.",
        ],
      },
    };
  const trailing = span.endOffset - walk.endOffset;
  const located: NuitkaLocatedConstantsBlob = {
    kind: "located",
    source: "headerless-incbin",
    headerOffset: null,
    blobOffset: anchorOffset,
    blobEnd: walk.endOffset,
    declaredSize: null,
    declaredCrc32: null,
    crcMatches: null,
    headerLengthMatches: false,
    firstChunkName: NUITKA_BYTECODE_CHUNK_NAME,
    protection: "open-source",
    limitations:
      trailing > 0
        ? [
            `${trailing} bytes follow the last chunk record inside the section; the chunk stream has no terminator, so the blob boundary stays at that record and those bytes are not interpreted.`,
          ]
        : [],
  };
  return { located, walkedBytes };
};

const scanAnchorSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
  spans: readonly AnchorSpan[],
  walkAllowance: AnchorWalkAllowance,
): NuitkaConstantsBlobLocation => {
  let firstFailure: NuitkaConstantsBlobLocation | undefined;
  let capped = false;
  for (const span of spans) {
    const { hits, limited } = anchorHits(image, reader, span);
    if (limited) return budgetUnknown();
    for (const hit of hits) {
      if (walkAllowance.remaining <= 0)
        return anchorWalkUnknown(walkAllowance.total);
      const {
        located,
        failure,
        capped: walkCapped,
        walkLimited,
        walkedBytes,
      } = locateHeaderlessBlob(
        image,
        reader,
        span,
        hit,
        walkAllowance.remaining,
      );
      walkAllowance.remaining -= walkedBytes;
      if (located !== undefined) return located;
      // A rejected anchor re-walks every record after it, so the allowance
      // that bounds all of them outranks a failure any single one reported.
      if (walkLimited === true) return anchorWalkUnknown(walkAllowance.total);
      if (walkCapped) capped = true;
      if (failure !== undefined && firstFailure === undefined)
        firstFailure = failure;
    }
  }
  // A walk the budget cut short leaves the blob boundary unknown, which
  // outranks any format failure seen at another anchor.
  if (capped) return budgetUnknown();
  return firstFailure ?? { kind: "absent" };
};

/** PE file-backed sections other than the resource directory: the anchor
 * targets of a 4.1.3+ image, kept to the ranges that lie inside the file.
 * The PE image owner decides every header fact; this module only projects
 * its sections. */
const peAnchorSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
): { spans: AnchorSpan[]; limited: boolean } => {
  let peImage: ReturnType<typeof readPeImage>;
  try {
    peImage = readPeImage(image, "headers");
  } catch (cause) {
    if (cause instanceof BinaryFormatFailure)
      return { spans: [], limited: false };
    throw cause;
  }
  reader.account(peImage.pe_size_of_headers);
  return {
    spans: peFileBackedSectionSpans(peImage)
      .filter(
        (section) =>
          section.offset <= image.length &&
          section.size <= image.length - section.offset,
      )
      .map((section) => ({
        offset: section.offset,
        size: section.size,
        endOffset: section.endOffset,
      })),
    limited: false,
  };
};

const elfAnchorSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
): { readonly spans: readonly AnchorSpan[]; readonly limited: boolean } =>
  elfNamedSectionSpans(image, reader, ELF_ANCHOR_SECTIONS);

const machoAnchorSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
  slice: { readonly offset: number; readonly size: number },
): { readonly spans: readonly AnchorSpan[]; readonly limited: boolean } =>
  machoNamedSectionSpans(image, reader, slice, MACHO_ANCHOR_SECTIONS);

/** Identifies the constants blob in one image: the legacy
 * resource-3 header only when the resource directory actually contains
 * `RT_RCDATA/3`, otherwise the headerless `.bytecode\0` anchor inside the
 * bounded carrier sections. */
export const locateNuitkaConstantsBlob = async (
  image: Buffer,
  options?: {
    readonly metadataReadBytes?: number;
    /** Cross-anchor chunk-stream walk ceiling; a test can lower it to reach
     * the stop without a quadratic-sized fixture. */
    readonly anchorWalkBytes?: number;
  },
): Promise<NuitkaConstantsBlobLocation> => {
  const reader = new NuitkaRangeReader(
    image,
    options?.metadataReadBytes ?? DEFAULT_METADATA_READ_BYTES,
  );
  // The caller's read budget sizes the walk allowance, so raising
  // `metadata_read_bytes` admits a larger blob. The image size caps it: past
  // that point every walk re-examines bytes another anchor already covered,
  // which also keeps an in-memory member's unlimited read allowance linear.
  const walkBytes =
    options?.anchorWalkBytes ??
    Math.min(
      options?.metadataReadBytes ?? DEFAULT_METADATA_READ_BYTES,
      image.length,
    );
  const walkAllowance: AnchorWalkAllowance = {
    remaining: walkBytes,
    total: walkBytes,
  };
  const container = nativeContainerOf(image);
  switch (container.kind) {
    case "pe": {
      const { span, limited } = resource3Span(image, reader);
      if (limited) return budgetUnknown();
      if (span !== undefined) return locateResourceBlob(image, reader, span);
      const sections = peAnchorSpans(image, reader);
      return sections.limited
        ? budgetUnknown()
        : scanAnchorSpans(image, reader, sections.spans, walkAllowance);
    }
    case "elf": {
      const { spans, limited } = elfAnchorSpans(image, reader);
      return limited
        ? budgetUnknown()
        : scanAnchorSpans(image, reader, spans, walkAllowance);
    }
    case "macho": {
      const { spans, limited } = machoAnchorSpans(image, reader, {
        offset: 0,
        size: image.length,
      });
      return limited
        ? budgetUnknown()
        : scanAnchorSpans(image, reader, spans, walkAllowance);
    }
    case "fat-macho": {
      reader.account(container.tableEnd);
      let firstFailure: NuitkaConstantsBlobLocation | undefined;
      let located: NuitkaLocatedConstantsBlob | undefined;
      const laterSliceNotes: string[] = [];
      for (const [index, slice] of container.slices.entries()) {
        const { spans, limited } = machoAnchorSpans(image, reader, slice);
        if (limited) {
          if (located !== undefined) {
            laterSliceNotes.push(
              `The artifact_limits.nuitka.metadata_read_bytes budget stopped examination of fat Mach-O slices after slice ${index - 1}; only the first located blob's module and constant facts are published.`,
            );
          } else {
            return budgetUnknown();
          }
          break;
        }
        const verdict = scanAnchorSpans(image, reader, spans, walkAllowance);
        if (verdict.kind === "located") {
          if (located === undefined) located = verdict;
          else
            laterSliceNotes.push(
              `Fat Mach-O slice ${index} carries another constants blob at offset ${verdict.blobOffset}; only the first located blob is decoded, so that slice's module and constant facts are not published.`,
            );
          continue;
        }
        if (verdict.kind === "unknown") {
          if (located === undefined) return verdict;
          // A later slice that could not be decided never falls through to
          // "absent"; the published facts name it as unexamined.
          laterSliceNotes.push(
            reader.budgetRemaining <= 0
              ? `The artifact_limits.nuitka.metadata_read_bytes budget stopped examination of fat Mach-O slices after slice ${index - 1}; only the first located blob's module and constant facts are published.`
              : `The constants blob boundary in fat Mach-O slice ${index} stayed unknown; that slice's module and constant facts are not published.`,
          );
          if (reader.budgetRemaining <= 0) break;
          continue;
        }
        if (verdict.kind === "format-failure" && firstFailure === undefined)
          firstFailure = verdict;
      }
      if (located !== undefined)
        return laterSliceNotes.length === 0
          ? located
          : {
              ...located,
              limitations: [...located.limitations, ...laterSliceNotes],
            };
      return firstFailure ?? { kind: "absent" };
    }
    default:
      return { kind: "absent" };
  }
};
