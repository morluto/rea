import { setImmediate } from "node:timers/promises";
import type { ByteSource } from "../../domain/byteSource.js";
import { decodeMachoFixedName } from "../../domain/apple/appleMachoNames.js";
import { BinaryReader, hasElfMagic } from "../../domain/binaryContainer.js";
import { hasDosMzMagic } from "../../domain/dosMz.js";
import { LC } from "../../domain/apple/machoLoadCommandCodes.js";
import {
  hashArtifactRange,
  uniqueArtifactRanges,
  type ArtifactCarrierRange,
  type ArtifactRangeCarrier,
  readArtifactRange as readExact,
} from "../ArtifactCarrierRange.js";

import {
  machoSectionBacking,
  readMachoSectionHeader,
} from "../../domain/apple/machoSectionHeader.js";
import {
  admitMachoSegmentCommand,
  readMachoSegmentHeader,
} from "../../domain/apple/machoSegmentHeader.js";
import {
  readFatHeaderPrefix,
  readMachoHeaderPrefixFacts,
  validateFatSliceIdentity,
  type FatSliceDeclaration,
} from "../../domain/apple/machoContainer.js";
import {
  elfSectionHeaderWidth,
  readElfSectionHeader,
} from "../../domain/elfSectionHeader.js";
import {
  elfProgramHeaderWidth,
  readElfProgramHeader,
} from "../../domain/elfProgramHeader.js";
import { readElfRawTableDeclarations } from "../../domain/elfRawTableDeclarations.js";
import { validateElfSectionTableFields } from "../../domain/elfDeclaredRanges.js";
import { readElfFixedHeader } from "../../domain/elfFixedHeader.js";
import { MAX_INSPECT_ELF_NOTE_ENTRIES } from "../../domain/native/elfNotes.js";
import {
  ELF_NOTE_HEADER_BYTES,
  elfNoteAlignment,
  elfNoteSectionStorage,
  isElfNotePadding,
  readElfNoteFrame,
  type ElfNoteAlignment,
} from "../../domain/native/elfNoteLayout.js";
import {
  MAX_INSPECT_PE_DIRECTORY_ENTRIES,
  MAX_INSPECT_PE_FILE_BYTES,
} from "../../domain/native/peResources.js";
import {
  frameLoadCommands,
  readMachoContainer,
  readSliceCommandTable,
  type ReadAt,
} from "../../domain/apple/machoLoadCommandReader.js";
import {
  abortIfNeeded,
  ArtifactReaderFailure,
  malformedArtifactFor,
  artifactParseFailure,
} from "../../resources/index.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import { locatePeResourcePayloads } from "../../domain/pe/peResourceLayout.js";
import { DENO_SECTION_MAGIC } from "./DenoSectionLayout.js";

const CPU_TYPE_ARM64 = 0x0100000c;
const PT_NOTE = 4;
const PN_XNUM = 0xffff;
const RT_RCDATA = 10;
const RESOURCE_NAME = "D3N0L4ND";
const SECTION_NAME = "d3n0l4nd";
const SECTION_NAME_BYTES = Buffer.from(SECTION_NAME, "latin1");
const SEGMENT_NAME = "__SUI";
const LINKEDIT_SEGMENT_NAME = "__LINKEDIT";
const ELF_NOTE_OWNER = Buffer.from("SUI\0", "latin1");
const ELF_NOTE_TYPE = 0x53554901;
const INTEL_CHUNK_BYTES = 1024 * 1024;
const MAX_DENO_INTEL_TRAILER_SENTINELS = 64;
const INTEL_SENTINEL = Buffer.concat([
  Buffer.from("<~sui-data~>", "latin1"),
  Buffer.from([0xef, 0xbe, 0xad, 0xde]),
]);

export interface DenoStandaloneLocation {
  readonly carrier: "mach-o" | "elf" | "pe";
  readonly embedding:
    | "mach-o-section"
    | "mach-o-intel-trailer"
    | "elf-note"
    | "pe-resource";
  readonly offset: number;
  readonly length: number;
}

export type DenoStandaloneProbe =
  | { readonly status: "absent" }
  | { readonly status: "present"; readonly location: DenoStandaloneLocation }
  | {
      readonly status: "present";
      readonly failure: ArtifactReaderFailure;
    };

interface SectionRange extends ArtifactCarrierRange {
  readonly embedding: DenoStandaloneLocation["embedding"];
}

interface IntelTrailer extends SectionRange {
  readonly sentinelOffset: number;
}

interface OwnedRange {
  readonly start: bigint;
  readonly end: bigint;
}

interface SliceScan {
  readonly found: SectionRange[];
  readonly unread: string | null;
}

interface Carrier extends ArtifactRangeCarrier {
  readonly archive:
    | { readonly start: number; readonly end: number }
    | undefined;
}

export const locateDenoStandalone = async (
  source: ByteSource,
  signal?: AbortSignal,
  archive?: { readonly start: number; readonly end: number },
): Promise<DenoStandaloneProbe> => {
  try {
    const location = await findDenoSection(source, signal, archive);
    return location === undefined
      ? { status: "absent" }
      : { status: "present", location };
  } catch (cause) {
    if (
      cause instanceof ArtifactReaderFailure &&
      (cause.reason === "malformed" ||
        cause.reason === "truncated" ||
        cause.reason === "unsupported" ||
        cause.reason === "limit")
    )
      return { status: "present", failure: cause };
    throw cause;
  }
};

const findDenoSection = async (
  source: ByteSource,
  signal?: AbortSignal,
  archive?: { readonly start: number; readonly end: number },
): Promise<DenoStandaloneLocation | undefined> => {
  const fileSize = source.size;
  if (!Number.isSafeInteger(fileSize) || fileSize < 4) return undefined;
  const carrier: Carrier = { source, signal, archive };
  const prefix = await readExact(carrier, 0, Math.min(fileSize, 64));
  if (prefix === undefined || prefix.length < 4) return undefined;
  const thin = readMachoHeaderPrefixFacts(prefix).format;
  const fat = readFatHeaderPrefix(prefix);
  if (thin !== null || fat.state === "incomplete" || fat.state === "parsed")
    return collapseRanges(carrier, "mach-o", await locateMachO(carrier));
  if (hasElfMagic(prefix))
    return collapseRanges(carrier, "elf", await locateElfNotes(carrier));
  if (hasDosMzMagic(prefix))
    return collapseRanges(
      carrier,
      "pe",
      await locatePeResources(carrier, prefix),
    );
  return undefined;
};

const locateMachO = async (carrier: Carrier): Promise<SectionRange[]> => {
  const readAt: ReadAt = async (offset, length) =>
    (await readExact(carrier, offset, length)) ?? Buffer.alloc(0);
  const container = await readMachoContainer(readAt, carrier.source.size);
  if (container.kind !== "thin" && container.kind !== "fat") return [];
  if (container.kind === "thin")
    return (
      await locateMachOSlice(carrier, readAt, 0, carrier.source.size, null)
    ).found;
  const found: SectionRange[] = [];
  const unread: string[] = [];
  const scan = async (
    label: string,
    rangeIssue: string | null | undefined,
    declaration: FatSliceDeclaration,
  ): Promise<void> => {
    if (rangeIssue != null) {
      unread.push(`${label} ${rangeIssue}`);
      return;
    }
    const result = await locateMachOSlice(
      carrier,
      readAt,
      declaration.offset,
      declaration.size,
      declaration,
    );
    found.push(...result.found);
    if (result.unread !== null) unread.push(`${label} ${result.unread}`);
  };
  for (const [index, slice] of container.header.slices.entries())
    await scan(
      `slice ${String(index)}`,
      container.header.rangeIssues[index]?.detail,
      slice,
    );
  const hidden = container.hidden;
  if (hidden?.status === "declared")
    await scan("hidden slice", hidden.rangeIssue?.detail, hidden.declaration);
  if (found.length > 0 && unread.length > 0)
    throw denoCarrierFailure(
      `universal Mach-O ${unread[0] ?? ""} beside a Deno section`,
    );
  return found;
};

const locateMachOSlice = async (
  carrier: Carrier,
  readAt: ReadAt,
  base: number,
  sliceSize: number,
  fat: FatSliceDeclaration | null,
): Promise<SliceScan> => {
  const table = await readSliceCommandTable(readAt, base, sliceSize);
  if (table.status !== "read")
    return { found: [], unread: `cannot be read: ${table.failure.detail}` };
  const identityIssue =
    fat === null ? null : validateFatSliceIdentity(fat, table.header);
  if (identityIssue !== null) return { found: [], unread: identityIssue };
  const found: SectionRange[] = [];
  const owned: OwnedRange[] = [];
  if (carrier.archive !== undefined)
    owned.push({
      start: BigInt(carrier.archive.start),
      end: BigInt(carrier.archive.end),
    });
  let confirmed = false;
  let damage: string | undefined;
  const framed = frameLoadCommands(table, (command) => {
    if (command.command !== LC.SEGMENT && command.command !== LC.SEGMENT_64)
      return;
    const segment64 = command.command === LC.SEGMENT_64;
    const parsedSegment = readMachoSegmentHeader(command.body, segment64, true);
    if (!parsedSegment.ok) {
      damage ??= "Mach-O segment command cannot be parsed";
      return;
    }
    const segment = parsedSegment.value;
    const admitted = admitMachoSegmentCommand(
      segment,
      command.body.byteLength,
      table.header.wide ? 64 : 32,
      sliceSize,
    );
    if (!admitted.ok) damage ??= admitted.error.message;
    if (segment64 !== table.header.wide)
      damage ??= "Mach-O segment command width disagrees with its header";
    const segmentName = decodeMachoFixedName(segment.nameBytes);
    if (segmentName !== LINKEDIT_SEGMENT_NAME && segment.fileSize > 0n) {
      const start = BigInt(base) + segment.fileOffset;
      owned.push({ start, end: start + segment.fileSize });
    }
    if (segmentName !== SEGMENT_NAME) return;
    const sectionSize = segment64 ? 80 : 68;
    const fitting = Math.floor(
      (command.body.byteLength - segment.headerSize) / sectionSize,
    );
    for (
      let index = 0;
      index < Math.min(segment.sectionCount, fitting);
      index += 1
    ) {
      abortIfNeeded(carrier.signal);
      const at = segment.headerSize + index * sectionSize;
      const parsedSection = readMachoSectionHeader(
        command.body.subarray(at, at + sectionSize),
        segment64,
        true,
      );
      if (!parsedSection.ok) {
        if (namesDenoSection(command.body, at)) throw denoSectionTruncated();
        damage ??= "Mach-O __SUI section is truncated";
        return;
      }
      const record = parsedSection.value;
      if (decodeMachoFixedName(record.nameBytes) !== SECTION_NAME) continue;
      confirmed = true;
      found.push(
        denoSectionRange(record, segment, base, sliceSize, carrier.source.size),
      );
    }
    if (segment.sectionCount <= fitting) return;
    if (
      namesDenoSection(command.body, segment.headerSize + fitting * sectionSize)
    )
      throw denoSectionTruncated();
    damage ??= "Mach-O __SUI segment is truncated";
  });
  if (confirmed && damage !== undefined) throw denoCarrierFailure(damage);
  if (confirmed && framed.status !== "framed")
    throw denoCarrierFailure("Mach-O load commands are truncated");
  if (framed.status !== "framed")
    return {
      found,
      unread: `load commands cannot be framed: ${framed.failure.detail}`,
    };
  if (damage !== undefined) return { found, unread: damage };
  if (found.length > 0 || table.header.cpuType === CPU_TYPE_ARM64)
    return { found, unread: null };
  return locateIntelTrailers(carrier, base, sliceSize, owned);
};

const namesDenoSection = (body: Uint8Array, at: number): boolean =>
  at + 16 <= body.byteLength &&
  decodeMachoFixedName(Buffer.from(body.subarray(at, at + 16))) ===
    SECTION_NAME;

const denoSectionRange = (
  record: Parameters<typeof machoSectionBacking>[0],
  segment: Parameters<typeof machoSectionBacking>[1],
  base: number,
  sliceSize: number,
  fileSize: number,
): SectionRange => {
  const { issue } = machoSectionBacking(record, segment);
  if (issue !== null)
    throw denoCarrierFailure(`Mach-O d3n0l4nd section ${issue}`);
  if (record.size > BigInt(Number.MAX_SAFE_INTEGER))
    throw denoCarrierFailure(
      "Mach-O d3n0l4nd section size is not a safe integer",
    );
  const length = Number(record.size);
  const fileOffset = record.offset;
  if (
    fileOffset > sliceSize ||
    length > sliceSize - fileOffset ||
    base + fileOffset > fileSize ||
    length > fileSize - (base + fileOffset)
  )
    throw denoCarrierFailure("Mach-O d3n0l4nd section exceeds the image");
  return { offset: base + fileOffset, length, embedding: "mach-o-section" };
};

const denoSectionTruncated = (): ArtifactReaderFailure =>
  denoCarrierFailure("Mach-O d3n0l4nd section is truncated");

const locateIntelTrailers = async (
  carrier: Carrier,
  base: number,
  sliceSize: number,
  owned: readonly OwnedRange[],
): Promise<SliceScan> => {
  const overlap = INTEL_SENTINEL.length + 8;
  let position = base + sliceSize;
  const tailBuf = Buffer.allocUnsafe(overlap);
  let tailLen = 0;
  const seam = Buffer.allocUnsafe(overlap * 2);
  const seamReader = new BinaryReader(seam, true, "deno");
  let examined = 0;
  let trailers: IntelTrailer[] = [];
  let truncated: number[] = [];
  let undersized: number[] = [];
  const pending = (): boolean =>
    trailers.length > 0 || truncated.length > 0 || undersized.length > 0;
  const scanRange = async (
    window: Buffer,
    windowReader: BinaryReader | undefined,
    windowFileOffset: number,
    initialSearchFrom: number,
  ): Promise<SliceScan | undefined> => {
    let searchFrom = initialSearchFrom;
    let lazyReader = windowReader;
    while (searchFrom >= 0) {
      const index = window.lastIndexOf(INTEL_SENTINEL, searchFrom);
      if (index < 0 || index > searchFrom) break;
      examined += 1;
      if (examined > MAX_DENO_INTEL_TRAILER_SENTINELS) {
        if (pending()) throw denoIntelSentinelLimit();
        return {
          found: [],
          unread: `has more than ${String(MAX_DENO_INTEL_TRAILER_SENTINELS)} trailer sentinels`,
        };
      }
      const lengthAt = index + INTEL_SENTINEL.length;
      const sentinelStart = windowFileOffset + index;
      searchFrom = index - 1;
      const at = BigInt(sentinelStart);
      if (owned.some((range) => at >= range.start && at < range.end)) continue;
      if (lengthAt + 8 > window.length) continue;
      lazyReader ??= new BinaryReader(window, true, "deno");
      const claimed = lazyReader.word(lengthAt, 64);
      const sliceEnd = base + sliceSize;
      const offset = sentinelStart + INTEL_SENTINEL.length + 8;
      if (offset < base || offset > sliceEnd) continue;
      const marker = await readExact(
        carrier,
        offset,
        DENO_SECTION_MAGIC.length,
      );
      if (marker === undefined || !marker.equals(DENO_SECTION_MAGIC)) continue;
      if (claimed < BigInt(DENO_SECTION_MAGIC.length)) {
        undersized.push(sentinelStart);
        continue;
      }
      if (claimed > BigInt(sliceEnd - offset)) {
        truncated.push(sentinelStart);
        continue;
      }
      const length = Number(claimed);
      const end = offset + length;
      const inside = (at: number): boolean => at >= offset && at < end;
      trailers = trailers.filter((trailer) => !inside(trailer.sentinelOffset));
      truncated = truncated.filter((at) => !inside(at));
      undersized = undersized.filter((at) => !inside(at));
      trailers.push({
        sentinelOffset: sentinelStart,
        offset,
        length,
        embedding: "mach-o-intel-trailer",
      });
    }
    return undefined;
  };
  let chunks = 0;
  while (position > base) {
    if (chunks > 0) await setImmediate();
    chunks += 1;
    abortIfNeeded(carrier.signal);
    const chunkStart = Math.max(base, position - INTEL_CHUNK_BYTES);
    const chunk = await readExact(carrier, chunkStart, position - chunkStart);
    if (chunk === undefined) {
      if (pending())
        throw denoCarrierFailure("Intel Mach-O slice is truncated");
      return { found: [], unread: "is truncated before its trailer search" };
    }
    if (tailLen === 0) {
      const early = await scanRange(
        chunk,
        undefined,
        chunkStart,
        chunk.length - 1,
      );
      if (early !== undefined) return early;
    } else {
      const seamPrefixLen = Math.min(overlap, chunk.length);
      const seamChunkStart = chunk.length - seamPrefixLen;
      chunk.copy(seam, 0, seamChunkStart, chunk.length);
      tailBuf.copy(seam, seamPrefixLen, 0, tailLen);
      const seamEarly = await scanRange(
        seam.subarray(0, seamPrefixLen + tailLen),
        seamReader,
        chunkStart + seamChunkStart,
        seamPrefixLen - 1,
      );
      if (seamEarly !== undefined) return seamEarly;
      if (seamChunkStart > 0) {
        const chunkEarly = await scanRange(
          chunk,
          undefined,
          chunkStart,
          seamChunkStart - 1,
        );
        if (chunkEarly !== undefined) return chunkEarly;
      }
    }
    const nextTailLen = Math.min(chunk.length, overlap);
    chunk.copy(tailBuf, 0, 0, nextTailLen);
    tailLen = nextTailLen;
    position = chunkStart;
  }
  if (truncated.length > 0)
    throw denoCarrierFailure("Intel Mach-O Deno trailer is truncated");
  if (undersized.length > 0)
    throw denoCarrierFailure(
      "Intel Mach-O Deno trailer length is shorter than its marker",
    );
  return { found: trailers, unread: null };
};

interface ElfNoteTable {
  offset: number;
  length: number;
  alignment: ElfNoteAlignment;
  copies: number;
}

interface ElfNoteWalk {
  readonly found: SectionRange[];
  damage: ArtifactReaderFailure | undefined;
}

const locateElfNotes = async (carrier: Carrier): Promise<SectionRange[]> => {
  const prefix = await readExact(carrier, 0, Math.min(carrier.source.size, 64));
  if (prefix === undefined) return [];
  const header = readElfFixedHeader(prefix, carrier.source.size);
  if (!header.ok) return [];
  const headerBytes =
    prefix.length >= header.value.headerSize
      ? prefix.subarray(0, header.value.headerSize)
      : await readExact(carrier, 0, header.value.headerSize);
  if (headerBytes === undefined) return [];
  const raw = readElfRawTableDeclarations(headerBytes, header.value);
  if (!raw.ok) return [];
  const walk: ElfNoteWalk = { found: [], damage: undefined };
  const damaged = (detail: string): void => {
    walk.damage ??= denoCarrierFailure(detail);
  };
  const little = header.value.byteOrder === "little";
  const { elfClass } = header.value;
  const { programs, sections } = raw.value;
  if (programs.count === PN_XNUM)
    damaged("ELF extended program numbering is unsupported");
  const sectionTable = validateElfSectionTableFields(raw.value);
  if (!sectionTable.ok) damaged(sectionTable.error);
  else if (sections.count === 0 && sections.offset !== 0n)
    damaged("ELF extended section numbering is unsupported");
  const programHeaders =
    programs.count === PN_XNUM
      ? undefined
      : await readElfHeaderTable(
          carrier,
          walk,
          programs,
          elfProgramHeaderWidth(elfClass),
          "program header table",
        );
  const sectionHeaders = sectionTable.ok
    ? await readElfHeaderTable(
        carrier,
        walk,
        sections,
        elfSectionHeaderWidth(elfClass),
        "section header table",
      )
    : undefined;
  const tables = new Map<string, ElfNoteTable>();
  const addTable = (offset: bigint, length: bigint, align: bigint): void => {
    if (
      offset < 0n ||
      length < 0n ||
      offset > BigInt(carrier.source.size) ||
      length > BigInt(carrier.source.size) - offset
    ) {
      damaged("ELF note table is truncated");
      return;
    }
    const fileOffset = Number(offset);
    const fileLength = Number(length);
    const alignment = elfNoteAlignment(align);
    const key = `${String(fileOffset)}:${String(fileLength)}:${String(alignment)}`;
    const existing = tables.get(key);
    if (existing !== undefined) {
      existing.copies += 1;
      return;
    }
    tables.set(key, {
      offset: fileOffset,
      length: fileLength,
      alignment,
      copies: 1,
    });
  };
  if (programHeaders !== undefined)
    for (
      let index = 0;
      index < programHeaders.length;
      index += programs.width
    ) {
      if (index % (programs.width * 128) === 0) {
        if (index > 0) await setImmediate();
        abortIfNeeded(carrier.signal);
      }
      const parsed = readElfProgramHeader(
        programHeaders.subarray(index, index + programs.width),
        header.value.elfClass,
        little,
      );
      if (!parsed.ok) {
        damaged(parsed.error.message);
        continue;
      }
      if (parsed.value.type !== PT_NOTE) continue;
      addTable(
        parsed.value.offset,
        parsed.value.fileSize,
        parsed.value.alignment,
      );
    }
  if (sectionHeaders !== undefined)
    for (
      let index = 0;
      index < sectionHeaders.length;
      index += sections.width
    ) {
      if (index % (sections.width * 128) === 0) {
        if (index > 0) await setImmediate();
        abortIfNeeded(carrier.signal);
      }
      const parsed = readElfSectionHeader(
        sectionHeaders.subarray(index, index + sections.width),
        header.value.elfClass,
        little,
      );
      if (!parsed.ok) {
        damaged(parsed.error.message);
        continue;
      }
      const storage = elfNoteSectionStorage(parsed.value);
      if (storage === "not-note") continue;
      if (storage === "compressed") {
        damaged("compressed ELF note sections are unsupported");
        continue;
      }
      addTable(parsed.value.offset, parsed.value.size, parsed.value.alignment);
    }
  let minimumNotes = 0;
  for (const table of tables.values())
    if (table.length > 0) minimumNotes += table.copies;
  let examined = 0;
  if (minimumNotes > MAX_INSPECT_ELF_NOTE_ENTRIES)
    walk.damage ??= denoElfNoteLimit();
  else
    for (const table of tables.values()) {
      const notes = await scanElfNoteTable(
        carrier,
        walk,
        table,
        little,
        examined,
      );
      examined += notes * table.copies;
      if (examined > MAX_INSPECT_ELF_NOTE_ENTRIES) break;
    }
  if (walk.found.length > 0 && walk.damage !== undefined) throw walk.damage;
  return walk.found;
};

const readElfHeaderTable = async (
  carrier: Carrier,
  walk: ElfNoteWalk,
  table: { offset: bigint; width: number; count: number },
  canonicalWidth: number,
  label: string,
): Promise<Buffer | undefined> => {
  if (table.count === 0) return undefined;
  const bytes = table.count * canonicalWidth;
  const body =
    table.width === canonicalWidth &&
    table.offset <= BigInt(carrier.source.size)
      ? await readExact(carrier, Number(table.offset), bytes)
      : undefined;
  if (body === undefined)
    walk.damage ??= denoCarrierFailure(`ELF ${label} cannot be read`);
  return body;
};

const scanElfNoteTable = async (
  carrier: Carrier,
  walk: ElfNoteWalk,
  table: ElfNoteTable,
  little: boolean,
  examined: number,
): Promise<number> => {
  const stop = (detail: string, notes: number): number => {
    walk.damage ??= denoCarrierFailure(detail);
    return notes;
  };
  let cursor = 0;
  let notes = 0;
  while (cursor + ELF_NOTE_HEADER_BYTES <= table.length) {
    if (notes > 0 && notes % 64 === 0) await setImmediate();
    abortIfNeeded(carrier.signal);
    notes += 1;
    if (examined + notes * table.copies > MAX_INSPECT_ELF_NOTE_ENTRIES) {
      walk.damage ??= denoElfNoteLimit();
      return notes;
    }
    const header = await readExact(
      carrier,
      table.offset + cursor,
      ELF_NOTE_HEADER_BYTES,
    );
    if (header === undefined)
      return stop("ELF note header is truncated", notes);
    const parsed = readElfNoteFrame(
      header,
      little,
      table.alignment,
      table.length - cursor,
    );
    if (!parsed.ok) return stop(parsed.error.message, notes);
    const { namesz, descsz, type, descriptor, next, framing } = parsed.value;
    const sui = namesz === ELF_NOTE_OWNER.length && type === ELF_NOTE_TYPE;
    if (framing !== "complete") {
      if (sui && (await confirmsSuiNote(carrier, table, cursor, descriptor)))
        throw denoCarrierFailure("ELF SUI note entry exceeds its table");
      return stop("ELF note entry exceeds its table", notes);
    }
    if (sui) {
      const name = await readExact(
        carrier,
        table.offset + cursor + ELF_NOTE_HEADER_BYTES,
        namesz,
      );
      if (name === undefined) return stop("ELF note name is truncated", notes);
      if (name.equals(ELF_NOTE_OWNER)) {
        const payload = await readSuiRange(
          carrier,
          table.offset + cursor + descriptor,
          descsz,
        );
        if (payload !== undefined) walk.found.push(payload);
      }
    }
    cursor += next;
  }
  if (cursor >= table.length) return notes;
  const counted = Math.max(notes, 1);
  const tailIssue =
    examined + counted * table.copies > MAX_INSPECT_ELF_NOTE_ENTRIES
      ? denoElfNoteLimit()
      : await noteTableTailIssue(carrier, table, cursor);
  walk.damage ??= tailIssue;
  return counted;
};

const noteTableTailIssue = async (
  carrier: Carrier,
  table: ElfNoteTable,
  cursor: number,
): Promise<ArtifactReaderFailure | undefined> => {
  const tail = await readExact(
    carrier,
    table.offset + cursor,
    table.length - cursor,
  );
  if (tail === undefined)
    return denoCarrierFailure("ELF note table is truncated");
  if (!isElfNotePadding(tail))
    return denoCarrierFailure("ELF note table has trailing non-zero bytes");
  return undefined;
};

const confirmsSuiNote = async (
  carrier: Carrier,
  table: ElfNoteTable,
  cursor: number,
  descriptor: number,
): Promise<boolean> => {
  const wanted = descriptor + 2 + SECTION_NAME_BYTES.length;
  if (wanted > table.length - cursor) return false;
  const at = table.offset + cursor;
  const name = await readExact(
    carrier,
    at + ELF_NOTE_HEADER_BYTES,
    ELF_NOTE_OWNER.length,
  );
  if (name === undefined || !name.equals(ELF_NOTE_OWNER)) return false;
  const prefix = await readExact(
    carrier,
    at + descriptor,
    2 + SECTION_NAME_BYTES.length,
  );
  return (
    prefix !== undefined &&
    new BinaryReader(prefix, true, "deno").u16(0) ===
      SECTION_NAME_BYTES.length &&
    prefix.subarray(2).equals(SECTION_NAME_BYTES)
  );
};

const readSuiRange = async (
  carrier: Carrier,
  descriptorOffset: number,
  descriptorLength: number,
): Promise<SectionRange | undefined> => {
  if (descriptorLength < 2) return undefined;
  const wanted = Math.min(descriptorLength, 2 + SECTION_NAME_BYTES.length);
  const prefix = await readExact(carrier, descriptorOffset, wanted);
  if (prefix === undefined)
    throw denoCarrierFailure("ELF SUI descriptor is truncated");
  const nameLength = new BinaryReader(prefix, true, "deno").u16(0);
  if (nameLength !== SECTION_NAME_BYTES.length) return undefined;
  if (2 + nameLength > descriptorLength || prefix.length < 2 + nameLength)
    return undefined;
  if (!prefix.subarray(2, 2 + nameLength).equals(SECTION_NAME_BYTES))
    return undefined;
  const length = descriptorLength - 2 - nameLength;
  const offset = descriptorOffset + 2 + nameLength;
  if (offset > carrier.source.size || length > carrier.source.size - offset)
    throw denoCarrierFailure("ELF SUI descriptor is truncated");
  return { offset, length, embedding: "elf-note" };
};

const locatePeResources = async (
  carrier: Carrier,
  prefix: Buffer,
): Promise<SectionRange[]> => {
  let payloads: Awaited<ReturnType<typeof locatePeResourcePayloads>>;
  try {
    payloads = await locatePeResourcePayloads(
      prefix,
      carrier.source.size,
      (offset, length) => readExact(carrier, offset, length),
      RT_RCDATA,
      RESOURCE_NAME,
      MAX_INSPECT_PE_DIRECTORY_ENTRIES,
    );
  } catch (cause) {
    if (cause instanceof ParseFailureError && cause.failure.kind === "limit") {
      const parserLimit = cause.failure.limit;
      throw new ArtifactReaderFailure("limit", cause.message, {
        cause,
        boundary: "capacity",
        parserLimit,
        fixedAllowance: {
          kind: "parser",
          name: parserLimit.name,
          limit: parserLimit.maximum,
          unit: "entries",
        },
      });
    }
    throw artifactParseFailure(cause, undefined);
  }
  return payloads.map(({ offset, bytes }) => {
    if (bytes > MAX_INSPECT_PE_FILE_BYTES) throw denoPeLimit();
    return { offset, length: bytes, embedding: "pe-resource" };
  });
};

const collapseRanges = async (
  carrier: Carrier,
  kind: DenoStandaloneLocation["carrier"],
  ranges: readonly SectionRange[],
): Promise<DenoStandaloneLocation | undefined> => {
  const unique = uniqueArtifactRanges(ranges);
  const chosen = unique[0];
  if (chosen === undefined) return undefined;
  if (unique.length > 1) {
    const conflict = () =>
      denoCarrierFailure(
        "Deno compile section is declared more than once with different bytes",
      );
    if (unique.some((range) => range.length !== chosen.length))
      throw conflict();
    // Disjoint copies fit in the carrier. Overlapping declarations must not
    // multiply payload reads beyond one carrier's worth of verification work.
    let remainingBytes = carrier.source.size;
    let chosenHash: string | undefined;
    for (const range of unique) {
      if (range.length > remainingBytes)
        throw denoLimit(
          "Deno compile duplicate-section verification exceeds the carrier file-size byte allowance. This release has no runtime override.",
          "capacity",
        );
      remainingBytes -= range.length;
      const hash = await hashArtifactRange(carrier, range.offset, range.length);
      if (hash === undefined)
        throw denoCarrierFailure("Deno compile section is truncated");
      if (chosenHash === undefined) chosenHash = hash;
      else if (hash !== chosenHash) throw conflict();
    }
  }
  return {
    carrier: kind,
    embedding: chosen.embedding,
    offset: chosen.offset,
    length: chosen.length,
  };
};

const denoCarrierFailure = malformedArtifactFor(
  "deno-standalone",
  "Deno compile carrier",
);

const denoLimit = (
  message: string,
  boundary: "capacity" | "file-size",
): ArtifactReaderFailure =>
  new ArtifactReaderFailure("limit", message, {
    boundary,
    userMessage: message,
  });

const denoIntelSentinelLimit = (): ArtifactReaderFailure =>
  denoLimit(
    `Deno compile Intel trailer search exceeds the fixed ${String(MAX_DENO_INTEL_TRAILER_SENTINELS)}-sentinel allowance before reaching the start of the image, so an enclosing trailer may remain unread. This release has no runtime override.`,
    "capacity",
  );

const denoElfNoteLimit = (): ArtifactReaderFailure =>
  denoLimit(
    `Deno compile ELF notes exceed the fixed ${String(MAX_INSPECT_ELF_NOTE_ENTRIES)}-note allowance. This release has no runtime override. Host memory and NODE_OPTIONS do not raise it.`,
    "capacity",
  );

const denoPeLimit = (): ArtifactReaderFailure =>
  denoLimit(
    "Deno compile PE resource payload exceeds the 512 MiB resource reader ceiling. This release has no runtime override.",
    "file-size",
  );
