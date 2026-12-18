import { inflateSync } from "node:zlib";
import { BinaryReader } from "../domain/binaryContainer.js";
import { LABVIEW_RSRC_MAGIC } from "../domain/labview/labviewArtifact.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  truncatedInput,
  type LimitRef,
} from "../domain/parseFailure.js";

const FORMAT = "labview-rsrc";
const HEADER_BYTES = 32;
const LIST_HEADER_BYTES = 20;
const BLOCK_HEADER_BYTES = 12;
const SECTION_START_BYTES = 20;
const MAX_BLOCKS = 4096;
const MAX_SECTIONS_PER_BLOCK = 4096;
const MAX_TOTAL_SECTIONS = 4096;
const MAX_DECODED_BYTES = 64 * 1024 * 1024;
const MAX_COMPRESSED_BYTES = 64 * 1024 * 1024;

export type LabviewCoding = "none" | "zlib" | "xor" | "unknown";

export interface LabviewSection {
  readonly index: number;
  readonly name: string | null;
  readonly storedBytes: number;
  readonly decodedBytes: number | null;
  readonly coding: LabviewCoding;
}

export interface LabviewBlock {
  readonly identifier: string;
  readonly sections: readonly LabviewSection[];
}

export type LabviewPresence = "present" | "absent" | "unknown";

export type LabviewVersionCoverage = "observed" | "absent" | "unknown";

export interface LabviewRsrc {
  readonly formatVersion: number;
  readonly fileType: string;
  readonly creator: string;
  readonly dataOffset: number;
  readonly dataBytes: number;
  readonly infoOffset: number;
  readonly infoBytes: number;
  readonly labviewVersion: string | null;
  readonly versionCoverage: LabviewVersionCoverage;
  readonly programTree: boolean;
  readonly blockDiagram: LabviewPresence;
  readonly frontPanel: LabviewPresence;
  readonly blocks: readonly LabviewBlock[];
  readonly decodeOmissions: Readonly<
    Partial<Record<LabviewDecodeOmission, number>>
  >;
}

export const LABVIEW_DECODE_ALLOWANCES = {
  compressed_allowance: MAX_COMPRESSED_BYTES,
  decoded_allowance: MAX_DECODED_BYTES,
} as const;

export type LabviewParseResult =
  | { readonly ok: true; readonly value: LabviewRsrc }
  | { readonly ok: false; readonly failure: ParseFailureError };

const inside = (offset: number, length: number, total: number): boolean =>
  offset >= 0 && length >= 0 && offset + length <= total;

const extentOf = (offset: number, requiredBytes: number, total: number) => ({
  availableBytes: Math.max(0, total - offset),
  requiredBytes,
});

const limit = (name: string, maximum: number, required?: number): LimitRef => ({
  name,
  maximum,
  ...(required === undefined ? {} : { required }),
});

/** RFC 1950 section 2.2: CM 8 is deflate, CINFO 7 is a 32 KiB window. */
const ZLIB_DEFLATE_METHOD = 8;
const ZLIB_MAX_WINDOW_INFO = 7;
/** RFC 1950 FLG bit 5: a preset dictionary identifier follows the header. */
const ZLIB_FDICT = 0x20;

const zlibHeader = (
  cmf: number,
  flg: number,
): { readonly presetDictionary: boolean } | undefined =>
  (cmf & 0x0f) === ZLIB_DEFLATE_METHOD &&
  cmf >> 4 <= ZLIB_MAX_WINDOW_INFO &&
  ((cmf << 8) | flg) % 31 === 0
    ? { presetDictionary: (flg & ZLIB_FDICT) !== 0 }
    : undefined;

const PLAIN_BLOCKS: ReadonlySet<string> = new Set(["LIBN", "RTSG", "PICC"]);

export type LabviewDecodeOmission =
  | "preset_dictionary"
  | "compressed_allowance"
  | "decoded_allowance"
  | "inflate_failed";

interface DecodeBudget {
  decodedRemaining: number;
  inputRemaining: number;
}

interface SectionDecoding {
  readonly coding: LabviewCoding;
  readonly omission?: LabviewDecodeOmission;
  readonly decodedBytes: number | null;
  readonly decoded: Buffer | undefined;
}

const decodeSection = (
  blockIdentifier: string,
  stored: Buffer,
  budget: DecodeBudget,
  cacheKey: string,
  cache: Map<string, SectionDecoding>,
): SectionDecoding => {
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;
  const unknown = (omission: LabviewDecodeOmission): SectionDecoding => ({
    coding: "unknown",
    omission,
    decodedBytes: null,
    decoded: undefined,
  });
  const result = (): SectionDecoding => {
    if (blockIdentifier === "LVzp")
      return { coding: "xor", decodedBytes: null, decoded: undefined };
    if (stored.length < 6 || PLAIN_BLOCKS.has(blockIdentifier))
      return { coding: "none", decodedBytes: null, decoded: undefined };
    const head = new BinaryReader(stored, false, FORMAT);
    const declared = head.u32(0);
    const zlib = zlibHeader(head.u8(4), head.u8(5));
    if (zlib === undefined)
      return { coding: "none", decodedBytes: null, decoded: undefined };
    if (zlib.presetDictionary) return unknown("preset_dictionary");
    if (stored.length > budget.inputRemaining)
      return unknown("compressed_allowance");
    if (declared > budget.decodedRemaining) return unknown("decoded_allowance");
    budget.inputRemaining -= stored.length;
    budget.decodedRemaining -= declared;
    try {
      const decoded = inflateSync(stored.subarray(4), {
        maxOutputLength: Math.max(1, declared),
      });
      if (decoded.length !== declared) return unknown("inflate_failed");
      return {
        coding: "zlib",
        decodedBytes: decoded.length,
        decoded: blockIdentifier === "vers" ? decoded : undefined,
      };
    } catch {
      return unknown("inflate_failed");
    }
  };
  const value = result();
  cache.set(cacheKey, value);
  return value;
};

const sectionName = (
  reader: BinaryReader,
  nameBase: number,
  nameOffset: number,
  infoEnd: number,
): string | null => {
  if (nameOffset === 0xffffffff) return null;
  const at = nameBase + nameOffset;
  if (!inside(at, 1, infoEnd))
    throw truncatedInput(FORMAT, "RSRC section name leaves the info section", {
      offset: at,
      field: "section name",
      extent: extentOf(at, 1, infoEnd),
    });
  const length = reader.u8(at);
  if (!inside(at + 1, length, infoEnd))
    throw truncatedInput(FORMAT, "RSRC section name exceeds the info section", {
      offset: at + 1,
      field: "section name",
      extent: extentOf(at + 1, length, infoEnd),
    });
  return reader.range(at + 1, length, "section name").toString("latin1");
};

const decodeVersion = (content: Uint8Array): string | null => {
  if (content.length < 4) return null;
  const majorHigh = (content[0] ?? 0) >>> 4;
  const majorLow = (content[0] ?? 0) & 0x0f;
  const minor = (content[1] ?? 0) >>> 4;
  if ([majorHigh, majorLow, minor].some((digit) => digit > 9)) return null;
  return `${String(majorHigh * 10 + majorLow)}.${String(minor)}`;
};

export const parseLabviewRsrc = (
  bytes: Buffer,
  origin = 0,
): LabviewParseResult => {
  const reader = new BinaryReader(bytes, false, FORMAT);
  try {
    if (
      bytes.length < LABVIEW_RSRC_MAGIC.length ||
      reader
        .range(0, LABVIEW_RSRC_MAGIC.length, "RSRC magic")
        .toString("latin1") !== LABVIEW_RSRC_MAGIC
    )
      throw malformedInput(FORMAT, "not an RSRC container", { offset: 0 });
    if (bytes.length < HEADER_BYTES)
      throw truncatedInput(
        FORMAT,
        `RSRC header needs ${String(HEADER_BYTES)} bytes; the container has ${String(bytes.length)}`,
        {
          offset: 0,
          field: "header",
          extent: { availableBytes: bytes.length, requiredBytes: HEADER_BYTES },
        },
      );
    const formatVersion = reader.u16(6);
    const fileType = reader.range(8, 4, "file type").toString("latin1");
    const creator = reader.range(12, 4, "creator").toString("latin1");
    const infoOffset = reader.u32(16);
    const infoBytes = reader.u32(20);
    const dataOffset = reader.u32(24);
    const dataBytes = reader.u32(28);
    if (
      !inside(dataOffset, dataBytes, bytes.length) ||
      !inside(infoOffset, infoBytes, bytes.length)
    ) {
      const [at, required] = inside(dataOffset, dataBytes, bytes.length)
        ? [infoOffset, infoBytes]
        : [dataOffset, dataBytes];
      throw truncatedInput(FORMAT, "RSRC data or info range exceeds the file", {
        offset: at,
        field: at === infoOffset ? "info offset" : "data offset",
        extent: extentOf(at, required, bytes.length),
      });
    }
    if (dataOffset < HEADER_BYTES)
      throw malformedInput(
        FORMAT,
        "RSRC data section overlaps the fixed header",
        { offset: 24, field: "data offset" },
      );
    if (
      dataBytes > 0 &&
      dataOffset < infoOffset + infoBytes &&
      infoOffset < dataOffset + dataBytes
    )
      throw malformedInput(FORMAT, "RSRC data and info sections overlap", {
        offset: 24,
        field: "data offset",
      });
    if (
      infoBytes < HEADER_BYTES + LIST_HEADER_BYTES ||
      infoOffset < HEADER_BYTES
    )
      throw truncatedInput(FORMAT, "RSRC info section is too small", {
        offset: infoOffset,
        field: "info offset",
        extent: {
          availableBytes: infoBytes,
          requiredBytes: HEADER_BYTES + LIST_HEADER_BYTES,
        },
      });
    const infoEnd = infoOffset + infoBytes;
    const dataEnd = dataOffset + dataBytes;
    const blockInfoOffset = reader.u32(infoOffset + 44);
    if (blockInfoOffset < HEADER_BYTES + LIST_HEADER_BYTES)
      throw malformedInput(
        FORMAT,
        "RSRC block-info offset overlaps its header",
        { offset: infoOffset + 44 },
      );
    const blockInfo = infoOffset + blockInfoOffset;
    if (!inside(blockInfo, 4, infoEnd))
      throw truncatedInput(
        FORMAT,
        "RSRC block-info list is outside the info section",
        {
          offset: blockInfo,
          field: "block-info offset",
          extent: extentOf(blockInfo, 4, infoEnd),
        },
      );
    const blockInfoBytes = reader.u32(infoOffset + 48);
    if (blockInfoBytes < 4)
      throw truncatedInput(FORMAT, "RSRC block-info list declares no records", {
        offset: infoOffset + 48,
        field: "block-info bytes",
        extent: { availableBytes: blockInfoBytes, requiredBytes: 4 },
      });
    const listEnd = Math.min(infoOffset + blockInfoBytes, infoEnd);
    const blockCount = reader.u32(blockInfo) + 1;
    const blockHeadersAt = blockInfo + 4;
    const headersEnd = blockHeadersAt + blockCount * BLOCK_HEADER_BYTES;
    if (!inside(blockHeadersAt, blockCount * BLOCK_HEADER_BYTES, listEnd))
      throw truncatedInput(FORMAT, "truncated RSRC block headers", {
        offset: blockHeadersAt,
        field: "block headers",
        extent: extentOf(
          blockHeadersAt,
          blockCount * BLOCK_HEADER_BYTES,
          listEnd,
        ),
      });
    if (blockCount > MAX_BLOCKS)
      throw decodeLimit(
        FORMAT,
        "RSRC block count exceeds the supported bound",
        limit("labview_rsrc_blocks", MAX_BLOCKS, blockCount),
        { offset: blockInfo },
      );

    const blocks: LabviewBlock[] = [];
    let labviewVersion: string | null = null;
    let sawVersionSection = false;
    let blockDiagram: LabviewPresence = "absent";
    let frontPanel: LabviewPresence = "absent";
    let programTree = false;
    const budget: DecodeBudget = {
      decodedRemaining: MAX_DECODED_BYTES,
      inputRemaining: MAX_COMPRESSED_BYTES,
    };
    const decodedSections = new Map<string, SectionDecoding>();
    const decodeOmissions: Partial<Record<LabviewDecodeOmission, number>> = {};
    let totalSections = 0;
    let namesBase = blockInfo;
    for (let blockIndex = 0; blockIndex < blockCount; blockIndex += 1) {
      const headerAt = blockHeadersAt + blockIndex * BLOCK_HEADER_BYTES;
      const identifier = reader
        .range(headerAt, 4, "block identifier")
        .toString("latin1");
      const sectionCount = reader.u32(headerAt + 4) + 1;
      const startsAt = blockInfo + reader.u32(headerAt + 8);
      if (startsAt < headersEnd)
        throw malformedInput(
          FORMAT,
          "RSRC section-start table overlaps the block headers",
          { offset: headerAt + 8, field: identifier },
        );
      const tableBytes = sectionCount * SECTION_START_BYTES;
      if (!inside(startsAt, tableBytes, listEnd))
        throw truncatedInput(FORMAT, "truncated RSRC section starts", {
          offset: startsAt,
          field: identifier,
          extent: extentOf(startsAt, tableBytes, listEnd),
        });
      if (sectionCount > MAX_SECTIONS_PER_BLOCK)
        throw decodeLimit(
          FORMAT,
          "RSRC section count exceeds the supported bound",
          limit(
            "labview_rsrc_sections_per_block",
            MAX_SECTIONS_PER_BLOCK,
            sectionCount,
          ),
          { offset: headerAt + 4, field: identifier },
        );
      totalSections += sectionCount;
      if (totalSections > MAX_TOTAL_SECTIONS)
        throw decodeLimit(
          FORMAT,
          "RSRC total section count exceeds the supported bound",
          limit(
            "labview_rsrc_total_sections",
            MAX_TOTAL_SECTIONS,
            totalSections,
          ),
          { offset: headerAt + 4, field: identifier },
        );
      namesBase = Math.max(namesBase, startsAt + tableBytes);
    }

    for (let blockIndex = 0; blockIndex < blockCount; blockIndex += 1) {
      const headerAt = blockHeadersAt + blockIndex * BLOCK_HEADER_BYTES;
      const identifier = reader
        .range(headerAt, 4, "block identifier")
        .toString("latin1");
      const sectionCount = reader.u32(headerAt + 4) + 1;
      const startsAt = blockInfo + reader.u32(headerAt + 8);
      const sections: LabviewSection[] = [];
      for (let index = 0; index < sectionCount; index += 1) {
        const at = startsAt + index * SECTION_START_BYTES;
        const declaredIndex = reader.i32(at);
        const nameOffset = reader.u32(at + 4);
        const sectionOffset = reader.u32(at + 12);
        const sectionAt = dataOffset + sectionOffset;
        if (!inside(sectionAt, 4, dataEnd))
          throw truncatedInput(FORMAT, "truncated RSRC section data header", {
            offset: sectionAt,
            field: identifier,
            extent: extentOf(sectionAt, 4, dataEnd),
          });
        const storedBytes = reader.u32(sectionAt);
        if (!inside(sectionAt + 4, storedBytes, dataEnd))
          throw truncatedInput(
            FORMAT,
            "RSRC section data exceeds the container's data section",
            {
              offset: sectionAt + 4,
              field: identifier,
              extent: extentOf(sectionAt + 4, storedBytes, dataEnd),
            },
          );
        const stored = reader.range(sectionAt + 4, storedBytes, "section data");
        const decoded = decodeSection(
          identifier,
          stored,
          budget,
          `${identifier}:${String(sectionOffset)}`,
          decodedSections,
        );
        if (decoded.omission !== undefined)
          decodeOmissions[decoded.omission] =
            (decodeOmissions[decoded.omission] ?? 0) + 1;
        if (identifier === "vers") {
          sawVersionSection = true;
          if (decoded.coding === "none" || decoded.coding === "zlib")
            labviewVersion ??= decodeVersion(decoded.decoded ?? stored);
        }
        sections.push({
          index: declaredIndex,
          name: sectionName(reader, namesBase, nameOffset, infoEnd),
          storedBytes,
          decodedBytes: decoded.decodedBytes,
          coding: decoded.coding,
        });
      }
      blocks.push({ identifier, sections });
      if (identifier.startsWith("BDH")) blockDiagram = "present";
      else if (identifier.startsWith("FPH")) frontPanel = "present";
      if (identifier === "LVzp") programTree = true;
    }
    return {
      ok: true,
      value: {
        formatVersion,
        fileType,
        creator,
        dataOffset,
        dataBytes,
        infoOffset,
        infoBytes,
        labviewVersion,
        versionCoverage:
          labviewVersion !== null
            ? "observed"
            : sawVersionSection
              ? "unknown"
              : "absent",
        blockDiagram,
        frontPanel,
        programTree,
        blocks,
        decodeOmissions,
      },
    };
  } catch (cause) {
    if (cause instanceof ParseFailureError)
      return { ok: false, failure: inSelectedFile(cause, origin) };
    throw cause;
  }
};

const inSelectedFile = (
  cause: ParseFailureError,
  origin: number,
): ParseFailureError => {
  const { offset } = cause.failure;
  if (origin === 0 || offset === undefined) return cause;
  return new ParseFailureError(
    { ...cause.failure, offset: origin + offset },
    { cause },
  );
};
