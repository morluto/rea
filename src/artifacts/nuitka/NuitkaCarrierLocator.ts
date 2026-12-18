import {
  BinaryFormatFailure,
  BinaryReader,
} from "../../domain/binaryContainer.js";
import { readPeImage, type PeImage } from "../../domain/native/peImage.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import {
  decompressKayGlobalPrefix,
  firstRecordParses,
  walkNuitkaMemberStream,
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
  readonly bodySize: number;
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
  readonly certificateTableOffset: number | null;
  readonly machine: number | null;
  readonly sliceName?: string;
  readonly toc?: NuitkaCarrierTocFacts;
}

export type NuitkaCarrierLocation =
  | {
      readonly status: "located";
      readonly candidates: readonly NuitkaCarrierCandidate[];
      readonly readBytes: number;
      readonly expandedBytesUsed: number;
      readonly limitations?: readonly string[];
    }
  | {
      readonly status: "conflict";
      readonly candidates: readonly NuitkaCarrierCandidate[];
      readonly readBytes: number;
      readonly expandedBytesUsed: number;
      readonly limitations?: readonly string[];
      readonly stoppedEarly?: true;
    }
  | {
      readonly status: "limited";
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
  readonly expandedBytes?: number;
  readonly memberCount?: number;
}

const DEFAULT_METADATA_READ_BYTES = 64 * 1024 * 1024;

interface RecognitionLedger {
  readonly options: NuitkaCarrierLocatorOptions;
  expandedUsed: number;
  stop: NuitkaLocatorLimit | null;
  readonly candidateWalk: { remainingBytes: number };
}

const beginRecognition = (
  options: NuitkaCarrierLocatorOptions | undefined,
): RecognitionLedger => ({
  options: options ?? {},
  expandedUsed: 0,
  stop: null,
  candidateWalk: {
    remainingBytes: options?.metadataReadBytes ?? DEFAULT_METADATA_READ_BYTES,
  },
});

interface Recognition {
  readonly image: Buffer;
  readonly ledger: RecognitionLedger;
  readonly signal: AbortSignal | undefined;
}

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
const TOC_DEBUG_MAGIC = Buffer.from("KAYKAY!\0", "latin1");
const RESOURCE_ID_NUITKA_PAYLOAD = 27;
const SCAN_WINDOW_BYTES = 4096;
const SCAN_OVERLAP_BYTES = TOC_DEBUG_MAGIC.length - 1;
const RESOURCE_TRAILER_BYTES = 8;
const U64_BYTES = 8;
const DIALECTS = ["posix", "windows"] as const;
type Dialect = (typeof DIALECTS)[number];
const CRC_MODES = [false, true] as const;
const MIN_TOC_BYTES = 12 + 2;
const TOC_SIZE_CEILING = 256 * 1024 * 1024;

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

const ELF_CARRIER_SECTIONS: readonly string[] = [".rodata"];
const MACHO_CARRIER_SECTIONS: readonly string[] = ["__const"];
const CERTIFICATE_DIRECTORY_INDEX = 4;
const CERTIFICATE_ALIGN = 8;

interface CarrierSpan {
  readonly carrier: NuitkaCarrierCandidate["carrier"];
  readonly offset: number;
  readonly size: number;
  readonly endOffset: number;
  readonly certificateTableOffset?: number;
  readonly machine?: number;
}

const magicAt = (bytes: Buffer, offset: number): "KAX" | "KAY" | undefined => {
  if (bytes.subarray(offset, offset + CARRIER_MAGIC_BYTES).equals(KAX_MAGIC))
    return "KAX";
  if (bytes.subarray(offset, offset + CARRIER_MAGIC_BYTES).equals(KAY_MAGIC))
    return "KAY";
  return undefined;
};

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
    ...(ledger.options.memberCount === undefined
      ? {}
      : { maxEntries: ledger.options.memberCount + 1 }),
    ...(remaining === undefined ? {} : { expandedBytesRemaining: remaining }),
    readBudget: ledger.candidateWalk,
  });
  if (parsed.status === "budget") {
    if (ledger.stop === null)
      ledger.stop =
        parsed.budget === "member_count"
          ? "artifact_limits.nuitka.member_count"
          : parsed.budget === "candidate_walk"
            ? "artifact_limits.nuitka.metadata_read_bytes"
            : "artifact_limits.nuitka.expanded_bytes";
    return undefined;
  }
  if (parsed.status !== "parsed") return undefined;
  if (
    ledger.options.memberCount !== undefined &&
    parsed.entries.length > ledger.options.memberCount
  ) {
    if (ledger.stop === null)
      ledger.stop = "artifact_limits.nuitka.member_count";
    return undefined;
  }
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

const streamWalk = (
  recognition: Recognition,
  at: number,
  end: number,
  dialect: Dialect,
  withCrc: boolean,
  perFile: boolean,
): { readonly terminatorEnd: number } | "malformed" | "budget" => {
  const walked = walkNuitkaMemberStream(
    recognition.image,
    at,
    end,
    { dialect, withCrc, perFile },
    recognition.ledger.candidateWalk,
  );
  if (walked.status === "budget") {
    if (recognition.ledger.stop === null)
      recognition.ledger.stop = "artifact_limits.nuitka.metadata_read_bytes";
    return "budget";
  }
  return walked.status === "terminated"
    ? { terminatorEnd: walked.terminatorEnd }
    : "malformed";
};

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
      DIALECTS.some((dialect) => firstRecordParses(plain, dialect, false)),
    signal,
    remaining === undefined ? {} : { maxBytes: remaining },
  );
  chargeExpanded(ledger, prefix.decompressedBytes, prefix.budgetStopped);
  if (prefix.failed !== null || prefix.truncated || prefix.budgetStopped)
    return false;
  return DIALECTS.some((dialect) =>
    firstRecordParses(prefix.plain, dialect, false),
  );
};

const kaySelfConsistent = async (
  recognition: Recognition,
  at: number,
  end: number,
): Promise<{ ok: boolean; streamEnd: number | null }> => {
  const stream = at + CARRIER_MAGIC_BYTES;
  const global = await kayGlobalSelfConsistent(recognition, stream, end);
  if (global)
    return {
      ok: true,
      streamEnd: null,
    };
  for (const dialect of DIALECTS)
    for (const withCrc of CRC_MODES) {
      const walked = streamWalk(
        recognition,
        stream,
        end,
        dialect,
        withCrc,
        true,
      );
      if (walked === "budget") return { ok: false, streamEnd: null };
      if (walked === "malformed") continue;
      return { ok: true, streamEnd: walked.terminatorEnd };
    }
  return { ok: false, streamEnd: null };
};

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

const payloadSelfConsistent = async (
  recognition: Recognition,
  candidate: NuitkaCarrierCandidate,
): Promise<{ ok: boolean; payloadEnd: number | null }> => {
  const image = recognition.image;
  const end = candidate.payloadOffset + candidate.payloadLength;
  if (candidate.magic === "KAX") {
    const stream = candidate.payloadOffset + CARRIER_MAGIC_BYTES;
    let anyParse = false;
    let trailingClear = false;
    let admittedEnd: number | null = null;
    for (const dialect of DIALECTS) {
      for (const withCrc of CRC_MODES) {
        const walked = streamWalk(
          recognition,
          stream,
          end,
          dialect,
          withCrc,
          false,
        );
        if (walked === "budget") return { ok: false, payloadEnd: null };
        if (walked === "malformed") continue;
        anyParse = true;
        if (
          closedTrailingClear(
            image,
            candidate.carrier,
            walked.terminatorEnd,
            end,
          )
        ) {
          trailingClear = true;
          admittedEnd = walked.terminatorEnd;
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
    payloadEnd: admitted ? (streamEnd ?? end) : null,
  };
};

const CONFLICT_STOP_LIMITATION =
  "Nuitka carrier admission stopped at the second self-consistent candidate; later magic sites were not examined, so the candidate list is not complete.";

interface AdmittedRange {
  readonly start: number;
  readonly end: number;
}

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
  const nested = (hit: number): boolean =>
    admittedRanges.some(({ start, end }) => hit > start && hit < end);
  const limitedBy = (parameter: NuitkaLocatorLimit) => ({
    candidates: [],
    limited: parameter,
    stoppedEarly: false,
  });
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
  const admitToc = async (
    span: CarrierSpan,
    hit: number,
  ): Promise<NuitkaLocatorLimit | null> => {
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
    let previousHits = new Set<number>();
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
      const hitAt = (at: number): number =>
        span.offset + cursor - overlap.length + at;
      const streamHits = new Set<number>();
      const tocHits = new Set<number>();
      for (const magic of [KAX_MAGIC, KAY_MAGIC])
        for (
          let at = view.indexOf(magic);
          at >= 0;
          at = view.indexOf(magic, at + 1)
        )
          streamHits.add(hitAt(at));
      for (
        let at = view.indexOf(TOC_DEBUG_MAGIC);
        at >= 0;
        at = view.indexOf(TOC_DEBUG_MAGIC, at + 1)
      )
        tocHits.add(hitAt(at));
      for (let at = 0; at + U64_BYTES <= view.length; at += 1) {
        const bytesLeft =
          span.endOffset - span.offset - cursor + overlap.length - at;
        if (tocHeadPlausible(view, at, bytesLeft)) tocHits.add(hitAt(at));
      }
      const windowHits = [...new Set([...streamHits, ...tocHits])].sort(
        (left, right) => left - right,
      );
      for (const hit of windowHits) {
        if (previousHits.has(hit)) continue;
        if (candidates.length >= 2) {
          stoppedEarly = true;
          break;
        }
        if (nested(hit)) continue;
        if (streamHits.has(hit) && ledger.candidateWalk.remainingBytes <= 0)
          return limitedBy("artifact_limits.nuitka.metadata_read_bytes");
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
      previousHits = new Set(windowHits);
      if (stoppedEarly) break;
      cursor += window;
      overlap = bytes.subarray(Math.max(0, bytes.length - SCAN_OVERLAP_BYTES));
    }
    if (limited) return limitedBy("artifact_limits.nuitka.metadata_read_bytes");
  }
  return { candidates, limited: false, stoppedEarly };
};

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

const peCertificateTable = (
  image: Buffer,
  reader: NuitkaRangeReader,
  peImage: PeImage,
): { offset: number | null; limitation: string | null } => {
  const entryAt =
    peImage.pe_data_directory_table_offset +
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
    address >= peImage.pe_size_of_headers &&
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
  peImage: PeImage,
): { spans: CarrierSpan[]; limitations: readonly string[] } => {
  const certificate = peCertificateTable(image, reader, peImage);
  const sections = peFileBackedSectionSpans(peImage);
  const spans: CarrierSpan[] = sections.map((section) => ({
    carrier:
      certificate.offset !== null ? "pe-certificate-overlay" : "pe-section",
    offset: section.offset,
    size: section.size,
    endOffset:
      certificate.offset !== null
        ? Math.min(section.endOffset, certificate.offset)
        : section.endOffset,
    ...(certificate.offset === null
      ? {}
      : { certificateTableOffset: certificate.offset }),
    machine: peImage.pe_machine,
  }));
  return {
    spans,
    limitations:
      certificate.limitation === null ? [] : [certificate.limitation],
  };
};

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
      ...(span.machine === null ? {} : { machine: span.machine }),
    })),
    limited,
  };
};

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

const withAppendedTail = (
  reader: NuitkaRangeReader,
  ledger: RecognitionLedger,
  located: NuitkaCarrierLocation,
  tail: Awaited<ReturnType<typeof appendedTailCandidate>>,
): NuitkaCarrierLocation => {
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
  let peImage: PeImage;
  try {
    peImage = readPeImage(image, "headers");
  } catch (cause) {
    if (cause instanceof BinaryFormatFailure) return { status: "absent" };
    throw cause;
  }
  reader.account(peImage.pe_size_of_headers);
  const resource = resourceCandidate(recognition, reader);
  if (resource.limited !== false)
    return limitedLocation(
      reader,
      resource.limited === true ? undefined : resource.limited,
    );
  const { spans, limitations: certificateLimitations } = peSectionSpans(
    image,
    reader,
    peImage,
  );
  const sections = await scanCarrierSpans(recognition, reader, spans);
  if (sections.limited !== false)
    return limitedLocation(reader, sections.limited);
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

const MACHO_CPU_NAMES: ReadonlyMap<number, string> = new Map([
  [0x01000007, "x86_64"],
  [0x0100000c, "arm64"],
  [0x0200000c, "arm64_32"],
]);
const ARM64_CPU_TYPE = 0x0100000c;
const ARM64E_CPU_SUBTYPE = 2;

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
  const tail = await appendedTailCandidate(recognition, reader);
  return withAppendedTail(reader, ledger, located, tail);
};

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
