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

import { BinaryReader } from "../../domain/binaryContainer.js";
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
      readonly stopReason: string;
    };

const budgetUnknown = (): NuitkaConstantsBlobLocation => ({
  kind: "unknown",
  limitations: [
    `The ${BUDGET_LIMIT_PARAMETER} budget stopped the constants blob identification.`,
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
 */
const walkChunkStream = (
  bytes: Buffer,
  start: number,
  end: number,
): StreamWalk => {
  let cursor = start;
  let records = 0;
  const stop = (stopReason: string): StreamWalk => ({
    chunkCount: records,
    endOffset: cursor,
    reachedEnd: false,
    stopReason,
  });
  for (;;) {
    if (cursor >= end)
      return { chunkCount: records, endOffset: cursor, reachedEnd: true };
    const nul = bytes.indexOf(0, cursor);
    if (nul < 0 || nul >= end)
      return stop(
        `The chunk name at offset ${cursor} has no NUL terminator inside the section.`,
      );
    const nameLength = nul - cursor;
    if (nameLength > NUITKA_CONSTANTS_CHUNK_NAME_LIMIT)
      return stop(
        `The chunk name at offset ${cursor} exceeds the ${NUITKA_CONSTANTS_CHUNK_NAME_LIMIT}-byte name limit.`,
      );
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
    walkChunkStream(image, blobOffset, span.endOffset).chunkCount > 0 &&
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
): {
  located?: NuitkaConstantsBlobLocation;
  failure?: NuitkaConstantsBlobLocation;
  capped?: boolean;
} => {
  const budgetCappedEnd = anchorOffset + reader.budgetRemaining;
  const walkEnd = Math.min(span.endOffset, budgetCappedEnd);
  const walk = walkChunkStream(image, anchorOffset, walkEnd);
  reader.account(walkEnd - anchorOffset);
  if (walkEnd < span.endOffset) return { capped: true };
  if (!walk.reachedEnd && walk.chunkCount === 0)
    return {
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
  return { located };
};

const scanAnchorSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
  spans: readonly AnchorSpan[],
): NuitkaConstantsBlobLocation => {
  let firstFailure: NuitkaConstantsBlobLocation | undefined;
  let capped = false;
  for (const span of spans) {
    const { hits, limited } = anchorHits(image, reader, span);
    if (limited) return budgetUnknown();
    for (const hit of hits) {
      const {
        located,
        failure,
        capped: walkCapped,
      } = locateHeaderlessBlob(image, reader, span, hit);
      if (located !== undefined) return located;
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
 * targets of a 4.1.3+ image, kept to the ranges that lie inside the file. */
const peAnchorSpans = (
  image: Buffer,
  reader: NuitkaRangeReader,
): { spans: AnchorSpan[]; limited: boolean } => {
  const sections = peFileBackedSectionSpans(image, reader);
  if (sections === undefined) return { spans: [], limited: false };
  return {
    spans: sections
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
  options?: { readonly metadataReadBytes?: number },
): Promise<NuitkaConstantsBlobLocation> => {
  const reader = new NuitkaRangeReader(
    image,
    options?.metadataReadBytes ?? DEFAULT_METADATA_READ_BYTES,
  );
  const container = nativeContainerOf(image);
  switch (container.kind) {
    case "pe": {
      const { span, limited } = resource3Span(image, reader);
      if (limited) return budgetUnknown();
      if (span !== undefined) return locateResourceBlob(image, reader, span);
      const sections = peAnchorSpans(image, reader);
      return sections.limited
        ? budgetUnknown()
        : scanAnchorSpans(image, reader, sections.spans);
    }
    case "elf": {
      const { spans, limited } = elfAnchorSpans(image, reader);
      return limited ? budgetUnknown() : scanAnchorSpans(image, reader, spans);
    }
    case "macho": {
      const { spans, limited } = machoAnchorSpans(image, reader, {
        offset: 0,
        size: image.length,
      });
      return limited ? budgetUnknown() : scanAnchorSpans(image, reader, spans);
    }
    case "fat-macho": {
      reader.account(container.tableEnd);
      let firstFailure: NuitkaConstantsBlobLocation | undefined;
      for (const slice of container.slices) {
        const { spans, limited } = machoAnchorSpans(image, reader, slice);
        if (limited) return budgetUnknown();
        const verdict = scanAnchorSpans(image, reader, spans);
        if (verdict.kind === "located") return verdict;
        // A slice whose blob boundary stayed unknown makes the image
        // unknown; it must not fall through to "absent".
        if (verdict.kind === "unknown") return verdict;
        if (verdict.kind === "format-failure" && firstFailure === undefined)
          firstFailure = verdict;
      }
      return firstFailure ?? { kind: "absent" };
    }
    default:
      return { kind: "absent" };
  }
};
