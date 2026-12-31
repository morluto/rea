import { setImmediate } from "node:timers/promises";
import { artifactFileByteSource } from "../ArtifactFileRange.js";
import type { ByteSource } from "../../domain/byteSource.js";
import { decodeMachoFixedName } from "../../domain/apple/appleMachoNames.js";
import {
  hasElfMagic,
  safeUnsignedBinaryNumber,
} from "../../domain/binaryContainer.js";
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
  admitMachoSegmentCommand,
  readMachoSegmentHeader,
} from "../../domain/apple/machoSegmentHeader.js";
import {
  machoSectionBacking,
  machoSectionHeaderSize,
  readMachoSectionHeader,
} from "../../domain/apple/machoSectionHeader.js";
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
import { constants as bufferConstants } from "node:buffer";
import {
  readPeResourceEntries,
  peResourceLimitBoundary,
} from "../../domain/pe/peResourceInventory.js";
import {
  hasPeResourceName,
  readPeResourceLayout,
} from "../../domain/pe/peResourceLayout.js";
import {
  MAX_INSPECT_PE_FILE_BYTES,
  MAX_INSPECT_PE_DIRECTORY_ENTRIES,
} from "../../domain/native/peResources.js";
import type { FileHandle } from "node:fs/promises";
import type { StableRegularFileDescriptor } from "../../filesystem/RegularFile.js";

import {
  ArtifactReaderFailure,
  malformedArtifact,
  truncatedArtifact,
  artifactParseFailure,
  artifactReaderLimitFailure,
  artifactFixedLimitFailure,
  abortIfNeeded,
} from "../../resources/index.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import {
  DEFAULT_NODE_SEA_READER_LIMITS,
  type NodeSeaReaderLimits,
} from "../../domain/artifactReaderLimits.js";
import {
  readFatContainerHeader,
  readFatHeaderPrefix,
  readMachoHeaderPrefixFacts,
  validateFatSliceIdentity,
  type FatSliceDeclaration,
} from "../../domain/apple/machoContainer.js";
import { readElfFixedHeader } from "../../domain/elfFixedHeader.js";
import {
  MachoLoadCommandCursor,
  readMachoLoadCommandTableHeader,
} from "../../domain/apple/machoLoadCommands.js";
import {
  ELF_NOTE_HEADER_BYTES,
  elfNoteAlignment,
  elfNoteSectionStorage,
  isElfNotePadding,
  readElfNoteFrame,
} from "../../domain/native/elfNoteLayout.js";
import {
  NODE_SEA_DUPLICATE_BLOB,
  NODE_SEA_ELF_DESCRIPTOR_TRUNCATED,
  NODE_SEA_ELF_NOTES_REPEATED,
  NODE_SEA_ELF_TABLE_TRUNCATED,
  NODE_SEA_MACHO_COMMANDS_TRUNCATED,
  NODE_SEA_MACHO_SEGMENT_TRUNCATED,
  NODE_SEA_TRUNCATED,
  observeNodeSeaFuseMatches,
  type NodeSeaFuseObservation,
} from "./NodeSeaBlob.js";

const PT_NOTE = 4;
const RT_RCDATA = 10;
const RESOURCE_NAME = "NODE_SEA_BLOB";
const SEA_SECTION = "__NODE_SEA_BLOB";
const FUSE_LENGTH = "NODE_SEA_FUSE_".length + 32 + 2;

export interface NodeSeaLocation {
  readonly carrier: "mach-o" | "elf" | "pe";
  readonly blobOffset: number;
  readonly blobLength: number;
}

interface MachoSliceScan {
  readonly ranges: readonly ArtifactCarrierRange[];
  readonly identityIssue?: string;
}

const EMPTY_MACHO_SLICE: MachoSliceScan = { ranges: [] };

interface Carrier extends ArtifactRangeCarrier {
  readonly limits?: NodeSeaReaderLimits;
}

const formatFailure = (message: string): ArtifactReaderFailure =>
  malformedArtifact("node-sea", message);

const truncatedFailure = (message: string): ArtifactReaderFailure =>
  truncatedArtifact("node-sea", message);

const limitFailure = (message: string): ArtifactReaderFailure =>
  new ArtifactReaderFailure("limit", message, { boundary: "memory" });

const admitBlobBytes = (carrier: Carrier, required: number): void => {
  const limits = carrier.limits ?? DEFAULT_NODE_SEA_READER_LIMITS;
  if (required > limits.blob_bytes)
    throw artifactReaderLimitFailure(
      "artifact_limits.node_sea.blob_bytes",
      limits.blob_bytes,
      "bytes",
      required,
      "memory",
    );
  if (required > bufferConstants.MAX_LENGTH)
    throw limitFailure(
      `Node SEA blob requires ${String(required)} bytes, exceeding this runtime's ${String(bufferConstants.MAX_LENGTH)}-byte Buffer representation limit; increasing artifact_limits.node_sea.blob_bytes cannot raise that runtime limit`,
    );
};

export const locateNodeSea = async (
  source: ByteSource,
  signal?: AbortSignal,
  limits: NodeSeaReaderLimits = DEFAULT_NODE_SEA_READER_LIMITS,
): Promise<NodeSeaLocation | undefined> => {
  const fileSize = source.size;
  if (!Number.isSafeInteger(fileSize) || fileSize < 4) return undefined;
  const carrier: Carrier = { source, signal, limits };
  const prefix = await readExact(carrier, 0, Math.min(fileSize, 64));
  if (prefix === undefined || prefix.length < 4) return undefined;
  const thin = readMachoHeaderPrefixFacts(prefix).format;
  const fat = readFatHeaderPrefix(prefix);
  if (thin !== null || fat.state === "incomplete" || fat.state === "parsed") {
    const ranges =
      thin !== null
        ? (await locateThinMachO(carrier, 0, fileSize)).ranges
        : await locateFatMachO(carrier, prefix);
    return collapseRanges(carrier, "mach-o", ranges);
  }
  if (hasElfMagic(prefix))
    return collapseRanges(
      carrier,
      "elf",
      await locateElfNotes(carrier, prefix),
    );
  if (hasDosMzMagic(prefix))
    return collapseRanges(
      carrier,
      "pe",
      await locatePeResources(carrier, prefix),
    );
  return undefined;
};

export const readNodeSeaBlob = async (
  source: StableRegularFileDescriptor,
  location: NodeSeaLocation,
  signal?: AbortSignal,
  limits: NodeSeaReaderLimits = DEFAULT_NODE_SEA_READER_LIMITS,
): Promise<Buffer> => {
  const {
    handle,
    initial: { size: fileSize },
  } = source;
  const carrier = {
    source: artifactFileByteSource(handle, fileSize, signal),
    signal,
    limits,
  };
  admitBlobBytes(carrier, location.blobLength);
  const bytes = await readExact(
    carrier,
    location.blobOffset,
    location.blobLength,
  );
  if (bytes === undefined) throw truncatedFailure(NODE_SEA_TRUNCATED);
  return bytes;
};

const FUSE_PREFIX_BYTES = Buffer.from("NODE_SEA_FUSE_", "ascii");

const isLowerHexByte = (byte: number): boolean =>
  (byte >= 0x30 && byte <= 0x39) || (byte >= 0x61 && byte <= 0x66);

const trailingFusePrefixOffset = (window: Buffer): number | undefined => {
  const hit = window.lastIndexOf(FUSE_PREFIX_BYTES);
  if (hit < 0) return undefined;
  const tail = window.subarray(hit);
  if (tail.length >= FUSE_LENGTH) return undefined;
  const hashEnd = FUSE_PREFIX_BYTES.length + 32;
  for (let index = FUSE_PREFIX_BYTES.length; index < tail.length; index += 1) {
    const byte = tail[index]!;
    if (index < hashEnd) {
      if (!isLowerHexByte(byte)) return undefined;
    } else if (index === hashEnd) {
      if (byte !== 0x3a) return undefined;
    } else {
      return undefined;
    }
  }
  return hit;
};

const isNodeSeaFuseAt = (buffer: Buffer, offset: number): boolean => {
  if (offset + FUSE_LENGTH > buffer.length) return false;
  const hashStart = offset + FUSE_PREFIX_BYTES.length;
  for (let index = 0; index < 32; index += 1) {
    if (!isLowerHexByte(buffer[hashStart + index]!)) return false;
  }
  if (buffer[hashStart + 32] !== 0x3a) return false;
  const state = buffer[hashStart + 33];
  return state === 0x30 || state === 0x31;
};

export const scanNodeSeaFuse = async (
  handle: FileHandle,
  fileSize: number,
  signal?: AbortSignal,
): Promise<NodeSeaFuseObservation> => {
  const matches = new Set<string>();
  const overlap = FUSE_LENGTH - 1;
  const chunkSize = 64 * 1024;
  const scratch = Buffer.allocUnsafe(overlap + chunkSize);
  let carryLength = 0;
  let position = 0;
  while (position < fileSize) {
    const length = Math.min(chunkSize, fileSize - position);
    let filled = 0;
    while (filled < length) {
      abortIfNeeded(signal);
      const observed = await handle.read(
        scratch,
        carryLength + filled,
        length - filled,
        position + filled,
      );
      abortIfNeeded(signal);
      if (observed.bytesRead === 0)
        throw new ArtifactReaderFailure(
          "integrity",
          "Node SEA carrier shrank during the fuse scan",
          { integrityCheck: "read-coverage" },
        );
      filled += observed.bytesRead;
    }
    const windowLength = carryLength + length;
    const window = scratch.subarray(0, windowLength);
    let searchFrom = 0;
    while (searchFrom <= windowLength - FUSE_LENGTH) {
      const hit = window.indexOf(FUSE_PREFIX_BYTES, searchFrom);
      if (hit < 0 || hit > windowLength - FUSE_LENGTH) break;
      if (isNodeSeaFuseAt(window, hit)) {
        matches.add(window.toString("ascii", hit, hit + FUSE_LENGTH));
        if (matches.size > 1) break;
        searchFrom = hit + FUSE_LENGTH;
      } else {
        searchFrom = hit + 1;
      }
    }
    position += length;
    if (position === fileSize) {
      const hit = trailingFusePrefixOffset(window);
      if (hit !== undefined) {
        const offset = position - windowLength + hit;
        throw truncatedArtifact(
          "node-sea",
          `Node SEA fuse sentinel at file offset ${String(offset)} is truncated.`,
          {
            offset,
            field: "fuse",
            availableBytes: windowLength - hit,
            requiredBytes: FUSE_LENGTH,
          },
        );
      }
      break;
    }
    if (matches.size > 1) {
      position = fileSize - overlap;
      carryLength = 0;
      continue;
    }
    carryLength = Math.min(overlap, windowLength);
    if (carryLength > 0)
      scratch.copyWithin(0, windowLength - carryLength, windowLength);
  }
  return observeNodeSeaFuseMatches([...matches]);
};

const collapseRanges = async (
  carrier: Carrier,
  kind: NodeSeaLocation["carrier"],
  ranges: readonly ArtifactCarrierRange[],
): Promise<NodeSeaLocation | undefined> => {
  const unique = uniqueArtifactRanges(ranges);
  const chosen = unique[0];
  if (chosen === undefined) return undefined;
  if (unique.length > 1) {
    if (unique.some((range) => range.length !== chosen.length))
      throw formatFailure(NODE_SEA_DUPLICATE_BLOB);
    // Disjoint copies fit in the file; overlapping declarations must not
    // multiply verification work by the number of native table entries.
    let remainingBytes = carrier.source.size;
    for (const range of unique) {
      if (range.length > remainingBytes)
        throw artifactFixedLimitFailure(
          {
            name: "Node SEA duplicate-blob verification allowance",
            kind: "work",
            limit: carrier.source.size,
            unit: "bytes",
          },
          "Node SEA duplicate-blob verification exceeds the carrier-byte work allowance.",
        );
      remainingBytes -= range.length;
    }
    const hashes = new Set<string>();
    for (const range of unique) {
      const hash = await hashArtifactRange(carrier, range.offset, range.length);
      if (hash === undefined) throw truncatedFailure(NODE_SEA_TRUNCATED);
      hashes.add(hash);
    }
    if (hashes.size !== 1) throw formatFailure(NODE_SEA_DUPLICATE_BLOB);
  }
  return {
    carrier: kind,
    blobOffset: chosen.offset,
    blobLength: chosen.length,
  };
};

const locateFatMachO = async (
  carrier: Carrier,
  prefix: Buffer,
): Promise<readonly ArtifactCarrierRange[]> => {
  let bytes = prefix;
  let header = readFatContainerHeader(bytes, carrier.source.size);
  if (header.state === "needs-data") {
    const required = await readExact(
      carrier,
      0,
      Math.min(carrier.source.size, header.requiredBytes),
    );
    if (required === undefined || required.length < header.requiredBytes)
      return [];
    bytes = required;
    header = readFatContainerHeader(bytes, carrier.source.size);
  }
  if (header.state !== "parsed") {
    if (readMachoHeaderPrefixFacts(bytes).format !== null)
      return (await locateThinMachO(carrier, 0, carrier.source.size)).ranges;
    return [];
  }
  const found: ArtifactCarrierRange[] = [];
  let identityIssue: string | undefined;
  for (const [index, slice] of header.slices.entries()) {
    if (slice === undefined || header.rangeIssues[index] != null) continue;
    const scan = await locateThinMachO(
      carrier,
      slice.offset,
      slice.size,
      slice,
    );
    for (const range of scan.ranges) found.push(range);
    identityIssue ??= scan.identityIssue;
  }
  if (found.length === 0 && identityIssue !== undefined)
    throw formatFailure(identityIssue);
  return found;
};

const locateThinMachO = async (
  carrier: Carrier,
  base: number,
  sliceSize: number,
  fat?: FatSliceDeclaration,
): Promise<MachoSliceScan> => {
  if (
    !Number.isSafeInteger(base) ||
    !Number.isSafeInteger(sliceSize) ||
    base < 0 ||
    sliceSize < 4 ||
    base > carrier.source.size ||
    sliceSize > carrier.source.size - base
  )
    return EMPTY_MACHO_SLICE;
  const header = await readExact(carrier, base, Math.min(32, sliceSize));
  if (header === undefined) return EMPTY_MACHO_SLICE;
  const framing = readMachoLoadCommandTableHeader(header, sliceSize);
  if (!framing.ok || framing.value === null) return EMPTY_MACHO_SLICE;
  const identityIssue =
    fat === undefined
      ? null
      : validateFatSliceIdentity(fat, framing.value.identity);
  const {
    headerSize,
    littleEndian: little,
    commandBytes: sizeofcmds,
  } = framing.value;
  const limits = carrier.limits ?? DEFAULT_NODE_SEA_READER_LIMITS;
  if (sizeofcmds > limits.recognition_load_command_bytes) {
    if (identityIssue !== null) return EMPTY_MACHO_SLICE;
    throw artifactReaderLimitFailure(
      "artifact_limits.node_sea.recognition_load_command_bytes",
      limits.recognition_load_command_bytes,
      "bytes",
      sizeofcmds,
      "memory",
    );
  }
  const commands = await readExact(carrier, base + headerSize, sizeofcmds);
  if (commands === undefined) return EMPTY_MACHO_SLICE;
  const found: ArtifactCarrierRange[] = [];
  const cursor = new MachoLoadCommandCursor(framing.value);
  let commandIndex = 0;
  while (cursor.nextOffset !== null) {
    if (commandIndex > 0 && commandIndex % 256 === 0) await setImmediate();
    commandIndex += 1;
    abortIfNeeded(carrier.signal);
    const read = cursor.read(commands.subarray(cursor.nextOffset));
    if (!read.ok) {
      if (found.length === 0) break;
      if (read.error.kind === "truncated")
        throw truncatedArtifact("node-sea", NODE_SEA_MACHO_COMMANDS_TRUNCATED, {
          field: "load_command",
          offset: base + headerSize + read.error.offset,
          ...read.error.extent,
        });
      throw formatFailure(`Mach-O Node SEA ${read.error.message}`);
    }
    const { command: cmd, offset, size } = read.value;
    if (cmd === LC.SEGMENT || cmd === LC.SEGMENT_64) {
      const segment64 = cmd === LC.SEGMENT_64;
      const sectionSize = machoSectionHeaderSize(segment64);
      const parsedSegment = readMachoSegmentHeader(
        commands.subarray(offset, offset + size),
        segment64,
        little,
      );
      const segment = parsedSegment.ok ? parsedSegment.value : undefined;
      const name =
        segment === undefined
          ? undefined
          : decodeMachoFixedName(segment.nameBytes);
      if (
        segment !== undefined &&
        (name === "NODE_SEA" || name === "__NODE_SEA")
      ) {
        const segmentHeader = segment.headerSize;
        const nsects = segment.sectionCount;
        const table = offset + segmentHeader;
        if (nsects > Math.floor((size - segmentHeader) / sectionSize)) {
          if (identityIssue !== null) continue;
          throw truncatedArtifact(
            "node-sea",
            NODE_SEA_MACHO_SEGMENT_TRUNCATED,
            {
              offset: base + headerSize + table,
              field: "section_table",
              availableBytes: size - segmentHeader,
              requiredBytes: nsects * sectionSize,
            },
          );
        }
        const admission = admitMachoSegmentCommand(
          segment,
          size,
          framing.value.wide ? 64 : 32,
          sliceSize,
        );
        for (let index = 0; index < nsects; index += 1) {
          if (index > 0 && index % 256 === 0) {
            await setImmediate();
            abortIfNeeded(carrier.signal);
          }
          const section = table + index * sectionSize;
          const parsedSection = readMachoSectionHeader(
            commands.subarray(section, section + sectionSize),
            segment64,
            little,
          );
          if (!parsedSection.ok)
            throw truncatedFailure(NODE_SEA_MACHO_SEGMENT_TRUNCATED);
          const record = parsedSection.value;
          if (decodeMachoFixedName(record.nameBytes) !== SEA_SECTION) continue;
          if (identityIssue !== null) return { ranges: [], identityIssue };
          if (!admission.ok)
            throw formatFailure(`Node SEA ${admission.error.message}`);
          const { issue } = machoSectionBacking(record, segment);
          if (issue !== null)
            throw formatFailure(`Mach-O Node SEA section ${issue}`);
          const fileOffset = record.offset;
          if (fileOffset > sliceSize)
            throw truncatedFailure(NODE_SEA_TRUNCATED);
          const length = Number(record.size);
          admitBlobBytes(carrier, length);
          found.push({ offset: base + fileOffset, length });
        }
      }
    }
  }
  if (found.length > 0) {
    const complete = cursor.finish();
    if (!complete.ok) throw formatFailure(`Mach-O Node SEA ${complete.error}`);
  }
  return { ranges: found };
};

const locateElfNotes = async (
  carrier: Carrier,
  prefix: Buffer,
): Promise<ArtifactCarrierRange[]> => {
  const header = readElfFixedHeader(prefix, carrier.source.size);
  if (!header.ok) return [];
  const little = header.value.byteOrder === "little";
  const { elfClass } = header.value;
  const fields = await readExact(
    carrier,
    0,
    Math.min(carrier.source.size, header.value.headerSize),
  );
  if (fields === undefined) return [];
  const raw = readElfRawTableDeclarations(fields, header.value);
  if (!raw.ok) return [];
  const { programs: programDeclarations, sections: sectionDeclarations } =
    raw.value;
  const phoff =
    safeUnsignedBinaryNumber(programDeclarations.offset) ?? undefined;
  const shoff =
    safeUnsignedBinaryNumber(sectionDeclarations.offset) ?? undefined;
  const phentsize = programDeclarations.width;
  const phnum = programDeclarations.count;
  const shentsize = sectionDeclarations.width;
  const shnum = sectionDeclarations.count;
  const found: ArtifactCarrierRange[] = [];
  let opaque: string | undefined;
  // Each note header takes at least 12 file bytes. The containing program or
  // section header also makes room in this allowance for one short tail read.
  // Overlapping declarations must not repeatedly scan the same bytes.
  const scan: NoteScan = {
    little,
    frames: Math.floor(carrier.source.size / ELF_NOTE_HEADER_BYTES),
  };
  const scanNote = async (
    offset: bigint,
    length: bigint,
    alignment: bigint,
  ): Promise<void> => {
    const note = {
      offset: safeUnsignedBinaryNumber(offset) ?? undefined,
      length: safeUnsignedBinaryNumber(length) ?? undefined,
      align: safeUnsignedBinaryNumber(alignment) ?? undefined,
    };
    const scanned = await scanElfNoteTable(
      carrier,
      note,
      scan,
      found.length > 0,
    );
    if (scanned === undefined) opaque ??= NODE_SEA_ELF_TABLE_TRUNCATED;
    else for (const range of scanned) found.push(range);
  };
  const programs = await readElfTables(carrier, {
    offset: phoff,
    count: phnum,
    entrySize: phentsize,
    minimumEntry: elfProgramHeaderWidth(elfClass),
  });
  if (programs === undefined && phnum > 0)
    opaque = NODE_SEA_ELF_TABLE_TRUNCATED;
  if (programs !== undefined)
    for (const [index, entry] of programs.entries()) {
      if (index > 0 && index % 256 === 0) await setImmediate();
      abortIfNeeded(carrier.signal);
      const parsedProgram = readElfProgramHeader(
        entry,
        header.value.elfClass,
        little,
      );
      if (!parsedProgram.ok) continue;
      const program = parsedProgram.value;
      if (program.type !== PT_NOTE) continue;
      await scanNote(program.offset, program.fileSize, program.alignment);
    }
  if (programs !== undefined && phnum > 0) {
    if (found.length > 0 && opaque !== undefined) throw formatFailure(opaque);
    return found;
  }
  if (!validateElfSectionTableFields(raw.value).ok) return [];
  const sections = await readElfTables(carrier, {
    offset: shoff,
    count: shnum,
    entrySize: shentsize,
    minimumEntry: elfSectionHeaderWidth(elfClass),
  });
  if (sections === undefined && shnum > 0)
    opaque ??= NODE_SEA_ELF_TABLE_TRUNCATED;
  if (sections !== undefined)
    for (const [index, entry] of sections.entries()) {
      if (index > 0 && index % 256 === 0) await setImmediate();
      abortIfNeeded(carrier.signal);
      const parsedSection = readElfSectionHeader(
        entry,
        header.value.elfClass,
        little,
      );
      if (!parsedSection.ok) continue;
      const section = parsedSection.value;
      const storage = elfNoteSectionStorage(section);
      if (storage === "not-note") continue;
      if (storage === "compressed") {
        opaque ??=
          "Compressed ELF note sections cannot establish raw Node SEA blob offsets";
        continue;
      }
      await scanNote(section.offset, section.size, section.alignment);
    }
  if (found.length > 0 && opaque !== undefined) throw formatFailure(opaque);
  return found;
};

const readElfTables = async (
  carrier: Carrier,
  table: {
    readonly offset: number | undefined;
    readonly count: number;
    readonly entrySize: number;
    readonly minimumEntry: number;
  },
): Promise<Buffer[] | undefined> => {
  if (table.count === 0) return [];
  if (
    table.offset === undefined ||
    table.entrySize < table.minimumEntry ||
    table.offset > carrier.source.size ||
    table.count >
      Math.floor((carrier.source.size - table.offset) / table.entrySize)
  )
    return undefined;
  const limits = carrier.limits ?? DEFAULT_NODE_SEA_READER_LIMITS;
  if (table.count > limits.recognition_header_count)
    throw artifactReaderLimitFailure(
      "artifact_limits.node_sea.recognition_header_count",
      limits.recognition_header_count,
      "count",
      table.count,
    );
  const entries: Buffer[] = [];
  for (let index = 0; index < table.count; index += 1) {
    if (index > 0 && index % 256 === 0) await setImmediate();
    if (index % 128 === 0) abortIfNeeded(carrier.signal);
    const offset = table.offset + index * table.entrySize;
    if (
      offset > carrier.source.size ||
      table.minimumEntry > carrier.source.size - offset
    )
      return undefined;
    const entry = await readExact(carrier, offset, table.minimumEntry);
    if (entry === undefined) return undefined;
    entries.push(entry);
  }
  return entries;
};

interface NoteScan {
  readonly little: boolean;
  frames: number;
}

const chargeNoteFrame = (scan: NoteScan, confirmed: boolean): boolean => {
  if (scan.frames === 0) {
    if (confirmed) throw formatFailure(NODE_SEA_ELF_NOTES_REPEATED);
    return false;
  }
  scan.frames -= 1;
  return true;
};

const scanElfNoteTable = async (
  carrier: Carrier,
  note: {
    readonly offset: number | undefined;
    readonly length: number | undefined;
    readonly align: number | undefined;
  },
  scan: NoteScan,
  alreadyFound: boolean,
): Promise<ArtifactCarrierRange[] | undefined> => {
  if (
    note.offset === undefined ||
    note.length === undefined ||
    note.offset > carrier.source.size ||
    note.length > carrier.source.size - note.offset
  )
    return undefined;
  const alignment = elfNoteAlignment(note.align === 8 ? 8 : 4);
  const found: ArtifactCarrierRange[] = [];
  let cursor = 0;
  let notes = 0;
  while (cursor + ELF_NOTE_HEADER_BYTES <= note.length) {
    if (notes > 0 && notes % 256 === 0) await setImmediate();
    notes += 1;
    abortIfNeeded(carrier.signal);
    if (!chargeNoteFrame(scan, alreadyFound || found.length > 0))
      return undefined;
    const header = await readExact(
      carrier,
      note.offset + cursor,
      ELF_NOTE_HEADER_BYTES,
    );
    if (header === undefined)
      return failNoteTable(alreadyFound || found.length > 0);
    const frame = readElfNoteFrame(
      header,
      scan.little,
      alignment,
      note.length - cursor,
    );
    if (!frame.ok || frame.value.framing === "truncated-name")
      return failNoteTable(alreadyFound || found.length > 0);
    const { namesz, descsz, descriptor, next, framing } = frame.value;
    const name = await readExact(
      carrier,
      note.offset + cursor + ELF_NOTE_HEADER_BYTES,
      Math.min(namesz, RESOURCE_NAME.length + 1),
    );
    if (name === undefined)
      return failNoteTable(alreadyFound || found.length > 0);
    const nul = name.indexOf(0);
    const owner = name.toString("latin1", 0, nul < 0 ? name.length : nul);
    if (owner === RESOURCE_NAME) {
      if (framing === "truncated-descriptor") {
        const start = note.offset + cursor;
        const remaining = note.length - cursor;
        throw truncatedArtifact(
          "node-sea",
          NODE_SEA_ELF_DESCRIPTOR_TRUNCATED,
          remaining < descriptor
            ? {
                field: "elf_note",
                offset: start,
                availableBytes: remaining,
                requiredBytes: descriptor + descsz,
              }
            : {
                field: "elf_note_descriptor",
                offset: start + descriptor,
                availableBytes: remaining - descriptor,
                requiredBytes: descsz,
              },
        );
      }
      admitBlobBytes(carrier, descsz);
      found.push({ offset: note.offset + cursor + descriptor, length: descsz });
    }
    if (framing !== "complete")
      return failNoteTable(alreadyFound || found.length > 0);
    cursor += next;
  }
  if (cursor < note.length) {
    const confirmed = alreadyFound || found.length > 0;
    if (!chargeNoteFrame(scan, confirmed)) return undefined;
    const tail = await readExact(
      carrier,
      note.offset + cursor,
      note.length - cursor,
    );
    if (tail === undefined) return failNoteTable(confirmed);
    if (!isElfNotePadding(tail))
      return failNoteTable(
        confirmed,
        "ELF note table has trailing non-zero bytes",
      );
  }
  return found;
};

const failNoteTable = (
  confirmed: boolean,
  detail = NODE_SEA_ELF_TABLE_TRUNCATED,
): undefined => {
  if (confirmed) throw formatFailure(detail);
  return undefined;
};

const locatePeResources = async (
  carrier: Carrier,
  prefix: Buffer,
): Promise<ArtifactCarrierRange[]> => {
  if (
    !(await hasPeResourceName(
      prefix,
      carrier.source.size,
      (offset, length) => readExact(carrier, offset, length),
      RT_RCDATA,
      RESOURCE_NAME,
      MAX_INSPECT_PE_DIRECTORY_ENTRIES,
    ))
  )
    return [];
  if (carrier.source.size > MAX_INSPECT_PE_FILE_BYTES) {
    throw limitFailure(
      "Node SEA PE inspection exceeds the 512 MiB PE parser input ceiling",
    );
  }
  const bytes = await readExact(carrier, 0, carrier.source.size);
  if (bytes === undefined) throw truncatedFailure(NODE_SEA_TRUNCATED);
  let layout: ReturnType<typeof readPeResourceLayout>;
  try {
    layout = readPeResourceLayout(bytes);
  } catch (cause) {
    if (cause instanceof ParseFailureError && cause.kind === "malformed")
      return [];
    throw cause;
  }
  let resources: Awaited<ReturnType<typeof readPeResourceEntries>>;
  try {
    resources = await readPeResourceEntries(
      bytes,
      layout,
      MAX_INSPECT_PE_DIRECTORY_ENTRIES,
      carrier.signal,
    );
  } catch (cause) {
    throw artifactParseFailure(cause, carrier.signal, peResourceLimitBoundary);
  }
  return resources.flatMap((resource) => {
    if (
      resource.type.kind !== "id" ||
      resource.type.id !== RT_RCDATA ||
      resource.name.kind !== "name" ||
      resource.name.name !== RESOURCE_NAME
    )
      return [];
    const range = resource.payload.location;
    admitBlobBytes(carrier, range.bytes);
    return [{ offset: range.offset, length: range.bytes }];
  });
};
