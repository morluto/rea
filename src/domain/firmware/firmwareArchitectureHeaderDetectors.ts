import { hex32Literal as hex32 } from "../hex32Literal.js";
import { readUint32At } from "../binaryContainer.js";
import { BoundedListCollector, boundedList } from "../boundedList.js";
import { elfFixedHeaderWidth, readElfFixedHeader } from "../elfFixedHeader.js";
import {
  EF_MIPS_32BITMODE,
  EF_MIPS_ABI,
  EF_MIPS_ABI2,
  EF_MIPS_ABI_O32,
  EF_MIPS_ABI_ON32,
  EF_MIPS_ARCH,
  EF_MIPS_ARCH_1,
  EF_MIPS_ARCH_32,
  EF_MIPS_ARCH_32R2,
} from "../mipsElfFlags.js";
import {
  UIMAGE_HEADER_SIZE,
  parseUImageHeaderFields,
} from "../uimageFormat.js";
import type {
  CortexMLoadBaseCandidate,
  ElfMachineTally,
  FileOffsetRange,
  FirmwareByteOrder,
  FirmwareCpuFamily,
  FirmwareWordSize,
  MipsElfDeclarations,
  UImageCandidateObservation,
} from "./firmwareArchitectureCandidates.js";

import {
  checkBaseWithFunctionPointers,
  highestVectorTableBase,
  type FunctionPointerCheck,
  type VectorTableCode,
} from "./firmwareFunctionPointerBase.js";
import { ESP_ROM_BOOTLOADER_OFFSETS, espChipForId } from "./espChips.js";
import { ESP_IMAGE_HEADER_BYTES, recognizeEspImage } from "./espImage.js";
import { espImageHeaderChipId, u32 } from "./espImageStructures.js";

const UIMAGE_MAGIC_BYTES = Buffer.from([0x27, 0x05, 0x19, 0x56]);
const ELF_MAGIC_BYTES = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
export const HEADER_SCAN_WINDOW_BYTES = 1024 * 1024;
export const MAX_RETAINED_UIMAGE_HEADERS = 64;
export const MAX_RETAINED_ELF_TALLIES = 32;
export const MAX_RETAINED_VECTOR_TABLES = 8;
export const MAX_SAMPLE_LOCATIONS = 16;
export const MAX_VECTOR_SCAN_OFFSET = 65536;
const VECTOR_TABLE_STEP_BYTES = 32;
const PROGRAM_START_STEP_BYTES = 128;

export interface UImageArchTraits {
  readonly cpuFamily: FirmwareCpuFamily;
  readonly wordSize: FirmwareWordSize;
  readonly byteOrder: FirmwareByteOrder;
}

const UIMAGE_IGNORED_ARCH = new Set(["invalid", "sandbox", "unknown"]);
const UIMAGE_ARCH_MAP: Readonly<Record<string, UImageArchTraits>> = {
  arm: { cpuFamily: "arm", wordSize: 32, byteOrder: "unknown" },
  arm64: { cpuFamily: "arm64", wordSize: 64, byteOrder: "little" },
  x86: { cpuFamily: "x86", wordSize: 32, byteOrder: "little" },
  x86_64: { cpuFamily: "x86_64", wordSize: 64, byteOrder: "little" },
  mips: { cpuFamily: "mips", wordSize: 32, byteOrder: "unknown" },
  mips64: { cpuFamily: "mips64", wordSize: 64, byteOrder: "unknown" },
  ppc: { cpuFamily: "powerpc", wordSize: "unknown", byteOrder: "big" },
  riscv: { cpuFamily: "riscv", wordSize: "unknown", byteOrder: "little" },
  xtensa: { cpuFamily: "xtensa", wordSize: 32, byteOrder: "unknown" },
  m68k: { cpuFamily: "m68k", wordSize: 32, byteOrder: "big" },
  sh: { cpuFamily: "sh", wordSize: 32, byteOrder: "unknown" },
  sparc: { cpuFamily: "sparc", wordSize: 32, byteOrder: "big" },
  sparc64: { cpuFamily: "sparc64", wordSize: 64, byteOrder: "big" },
  microblaze: { cpuFamily: "microblaze", wordSize: 32, byteOrder: "unknown" },
  nios2: { cpuFamily: "nios2", wordSize: 32, byteOrder: "little" },
  arc: { cpuFamily: "arc", wordSize: 32, byteOrder: "unknown" },
  avr32: { cpuFamily: "avr32", wordSize: 32, byteOrder: "big" },
};

export const mapUImageArch = (archName: string): UImageArchTraits | null => {
  if (UIMAGE_IGNORED_ARCH.has(archName)) return null;
  return (
    UIMAGE_ARCH_MAP[archName] ?? {
      cpuFamily: "other",
      wordSize: "unknown",
      byteOrder: "unknown",
    }
  );
};

const ELF_ARCH_BY_NAME: Readonly<Record<string, FirmwareCpuFamily>> = {
  x86: "x86",
  x86_64: "x86_64",
  arm: "arm",
  arm64: "arm64",
  mips: "mips",
  powerpc: "powerpc",
  riscv: "riscv",
  xtensa: "xtensa",
  hexagon: "hexagon",
};

const ELF_ARCH_BY_MACHINE: Readonly<Record<number, FirmwareCpuFamily>> = {
  2: "sparc",
  4: "m68k",
  18: "sparc",
  42: "sh",
  43: "sparc64",
  113: "nios2",
  185: "avr32",
  189: "microblaze",
  195: "arc",
};

const mapElfCpuFamily = (
  machine: number,
  architecture: string | null,
): FirmwareCpuFamily => {
  if (architecture !== null && ELF_ARCH_BY_NAME[architecture] !== undefined) {
    return ELF_ARCH_BY_NAME[architecture];
  }
  return ELF_ARCH_BY_MACHINE[machine] ?? "other";
};

const scanMagicOffsets = async (options: {
  readonly bytes: Buffer;
  readonly limit: number;
  readonly magic: Buffer;
  readonly minRemaining: number;
  readonly onOffset: (offset: number) => void;
  readonly checkActive?: (() => void) | undefined;
}): Promise<void> => {
  const { bytes, limit, magic, minRemaining, onOffset, checkActive } = options;
  const maxStart = limit - minRemaining;
  if (maxStart < 0) return;
  for (
    // not-an-allowance: windowed byte scan cursor
    let winStart = 0;
    winStart <= maxStart;
    winStart += HEADER_SCAN_WINDOW_BYTES
  ) {
    if (winStart > 0) {
      checkActive?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
      checkActive?.();
    }
    const lastStart = Math.min(
      maxStart,
      winStart + HEADER_SCAN_WINDOW_BYTES - 1,
    );
    const winSliceEnd = Math.min(limit, lastStart + magic.length);
    const windowView = bytes.subarray(winStart, winSliceEnd);
    let relIdx = windowView.indexOf(magic, 0);
    while (relIdx !== -1) {
      const absIdx = winStart + relIdx;
      if (absIdx <= lastStart) onOffset(absIdx);
      relIdx = windowView.indexOf(magic, relIdx + 1);
    }
  }
};

export interface UImageArchGroup {
  readonly ih_arch_name: string;
  readonly mapped: UImageArchTraits;
  readonly first: UImageCandidateObservation;
  readonly count: number;
  readonly sample_locations: readonly FileOffsetRange[];
  readonly omitted_locations: number;
}

interface UImageArchAccumulator {
  readonly ih_arch_name: string;
  readonly mapped: UImageArchTraits;
  readonly first: UImageCandidateObservation;
  // not-an-allowance: total verified uImage headers for this architecture
  count: number;
  readonly locations: BoundedListCollector<FileOffsetRange>;
}

export const scanUImageHeaders = async (
  bytes: Buffer,
  limit: number,
  checkActive?: () => void,
) => {
  const collector = new BoundedListCollector<UImageCandidateObservation>(
    MAX_RETAINED_UIMAGE_HEADERS,
  );
  const archMap = new Map<string, UImageArchAccumulator>();
  // not-an-allowance: total verified uImage headers found
  let total = 0;
  await scanMagicOffsets({
    bytes,
    limit,
    magic: UIMAGE_MAGIC_BYTES,
    minRemaining: UIMAGE_HEADER_SIZE,
    checkActive,
    onOffset: (offset) => {
      const parsed = parseUImageHeaderFields(
        bytes.subarray(offset, offset + UIMAGE_HEADER_SIZE),
      );
      if (!parsed.ok) return;
      const h = parsed.value;
      total += 1;
      const observation: UImageCandidateObservation = {
        file_offset: offset,
        header_end: offset + UIMAGE_HEADER_SIZE,
        raw_ih_arch: h.arch,
        ih_arch_name: `${h.archName}`,
        raw_ih_comp: h.compression,
        ih_comp_name: `${h.compressionName}`,
        ih_type_name: `${h.typeName}`,
        load_address: hex32(h.loadAddress),
        entry_point: hex32(h.entryPoint),
        payload_size: h.payloadSize,
        image_name: h.name === null ? null : `${h.name}`,
        payload_mapping_note: `load_address and entry_point describe the payload after the 64-byte uImage header (compression: ${h.compressionName}), not a file-offset-0 mapping of the input.`,
      };
      collector.push(observation);

      const mapped = mapUImageArch(observation.ih_arch_name);
      if (mapped !== null) {
        let acc = archMap.get(observation.ih_arch_name);
        if (acc === undefined) {
          acc = {
            ih_arch_name: observation.ih_arch_name,
            mapped,
            first: observation,
            count: 0,
            locations: new BoundedListCollector<FileOffsetRange>(
              MAX_SAMPLE_LOCATIONS,
            ),
          };
          archMap.set(observation.ih_arch_name, acc);
        }
        acc.count += 1;
        acc.locations.push({
          start: observation.file_offset,
          end: observation.header_end,
        });
      }
    },
  });
  const bounded = collector.toList();
  const archGroups: UImageArchGroup[] = [...archMap.values()].map((acc) => {
    const locs = acc.locations.toList();
    return {
      ih_arch_name: acc.ih_arch_name,
      mapped: acc.mapped,
      first: acc.first,
      count: acc.count,
      sample_locations: [...locs.items],
      omitted_locations: locs.omitted,
    };
  });
  return {
    report: { total, omitted: bounded.omitted, items: [...bounded.items] },
    archGroups,
  };
};

const EF_MIPS_ARCH_2 = 0x10000000;
const EF_MIPS_ARCH_3 = 0x20000000;
const EF_MIPS_ARCH_4 = 0x30000000;
const EF_MIPS_ARCH_5 = 0x40000000;
const EF_MIPS_ARCH_64 = 0x60000000;
const EF_MIPS_ARCH_64R2 = 0x80000000;
const EF_MIPS_ARCH_32R6 = 0x90000000;
const EF_MIPS_ARCH_64R6 = 0xa0000000;
const EF_MIPS_ABI_O64 = 0x00002000;
const EF_MIPS_ABI_EABI32 = 0x00003000;
const EF_MIPS_ABI_EABI64 = 0x00004000;
const EF_MIPS_ARCH_ASE = 0x0f000000;
const EF_MIPS_ARCH_ASE_MICROMIPS = 0x02000000;
const EF_MIPS_ARCH_ASE_M16 = 0x04000000;
const MIPS_WIDTH_FLAGS_MASK =
  (EF_MIPS_ARCH |
    EF_MIPS_ARCH_ASE |
    EF_MIPS_ABI |
    EF_MIPS_32BITMODE |
    EF_MIPS_ABI_ON32 |
    EF_MIPS_ABI2) >>>
  0;

const parseMipsElfDeclarations = (flags: number): MipsElfDeclarations => {
  const uFlags = flags >>> 0;
  const archField = (uFlags & EF_MIPS_ARCH) >>> 0;
  let archBits: MipsElfDeclarations["arch_bits"] = "unknown";
  if (
    archField === EF_MIPS_ARCH_1 ||
    archField === EF_MIPS_ARCH_2 ||
    archField === EF_MIPS_ARCH_32 ||
    archField === EF_MIPS_ARCH_32R2 ||
    archField === EF_MIPS_ARCH_32R6
  ) {
    archBits = 32;
  } else if (
    archField === EF_MIPS_ARCH_3 ||
    archField === EF_MIPS_ARCH_4 ||
    archField === EF_MIPS_ARCH_5 ||
    archField === EF_MIPS_ARCH_64 ||
    archField === EF_MIPS_ARCH_64R2 ||
    archField === EF_MIPS_ARCH_64R6
  ) {
    archBits = 64;
  }

  const abiField = (uFlags & EF_MIPS_ABI) >>> 0;
  const hasAbi2 = (uFlags & EF_MIPS_ABI2) !== 0;
  const hasOn32 = (uFlags & EF_MIPS_ABI_ON32) !== 0;
  let abi: MipsElfDeclarations["abi"] = "unknown";
  if (hasAbi2 && !hasOn32 && abiField === 0) {
    abi = "n32";
  } else if (!hasAbi2 && !hasOn32) {
    if (abiField === 0) abi = "unspecified";
    else if (abiField === EF_MIPS_ABI_O32) abi = "o32";
    else if (abiField === EF_MIPS_ABI_O64) abi = "o64";
    else if (abiField === EF_MIPS_ABI_EABI32) abi = "eabi32";
    else if (abiField === EF_MIPS_ABI_EABI64) abi = "eabi64";
  }

  const aseField = (uFlags & EF_MIPS_ARCH_ASE) >>> 0;
  const isaEncoding: MipsElfDeclarations["isa_encoding"] =
    aseField === 0
      ? "standard"
      : aseField === EF_MIPS_ARCH_ASE_M16
        ? "mips16"
        : aseField === EF_MIPS_ARCH_ASE_MICROMIPS
          ? "micromips"
          : "unknown";

  return {
    arch_bits: archBits,
    abi,
    isa_encoding: isaEncoding,
    mode_32bit: (uFlags & EF_MIPS_32BITMODE) !== 0,
    raw_arch_abi_flags: hex32((uFlags & MIPS_WIDTH_FLAGS_MASK) >>> 0),
  };
};

interface ElfBucket {
  readonly machine: number;
  readonly cpuFamily: FirmwareCpuFamily;
  readonly elfClass: 32 | 64;
  readonly byteOrder: "little" | "big";
  readonly mipsDeclarations: MipsElfDeclarations | null;
  // not-an-allowance: valid ELF header tally
  count: number;
  readonly locations: BoundedListCollector<FileOffsetRange>;
}

export const scanEmbeddedElfHeaders = async (
  bytes: Buffer,
  limit: number,
  totalArtifactBytes: number,
  checkActive?: () => void,
) => {
  const buckets = new Map<string, ElfBucket>();
  // not-an-allowance: total valid ELF headers found
  let totalValid = 0;
  await scanMagicOffsets({
    bytes,
    limit,
    magic: ELF_MAGIC_BYTES,
    minRemaining: 52,
    checkActive,
    onOffset: (offset) => {
      const slice = bytes.subarray(offset, Math.min(limit, offset + 64));
      const parsed = readElfFixedHeader(slice, totalArtifactBytes - offset);
      if (!parsed.ok || parsed.value.machine === 0) return;
      const h = parsed.value;
      if (h.type === 0 || h.type > 4) return;
      totalValid += 1;
      const cpuFamily = mapElfCpuFamily(h.machine, h.architecture);
      const mipsDeclarations =
        cpuFamily === "mips" ? parseMipsElfDeclarations(h.flags) : null;
      const key =
        mipsDeclarations === null
          ? `${h.machine}:${h.elfClass}:${h.byteOrder}`
          : `${h.machine}:${h.elfClass}:${h.byteOrder}:${mipsDeclarations.raw_arch_abi_flags}`;
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = {
          machine: h.machine,
          cpuFamily,
          elfClass: h.elfClass,
          byteOrder: h.byteOrder,
          mipsDeclarations,
          count: 0,
          locations: new BoundedListCollector<FileOffsetRange>(
            MAX_SAMPLE_LOCATIONS,
          ),
        };
        buckets.set(key, bucket);
      }
      bucket.count += 1;
      bucket.locations.push({
        start: offset,
        end: offset + elfFixedHeaderWidth(h.elfClass),
      });
    },
  });

  const sortedBuckets = [...buckets.values()].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    if (a.machine !== b.machine) return a.machine - b.machine;
    if (a.elfClass !== b.elfClass) return a.elfClass - b.elfClass;
    if (a.byteOrder !== b.byteOrder) {
      return a.byteOrder === "little" ? -1 : 1;
    }
    const aMips = a.mipsDeclarations?.raw_arch_abi_flags ?? "";
    const bMips = b.mipsDeclarations?.raw_arch_abi_flags ?? "";
    return aMips < bMips ? -1 : aMips > bMips ? 1 : 0;
  });

  let consensus: "absent" | "unanimous" | "majority" | "mixed" = "absent";
  if (sortedBuckets.length === 1) consensus = "unanimous";
  else if (sortedBuckets.length > 1) {
    const top = sortedBuckets[0]!;
    const second = sortedBuckets[1]!;
    consensus =
      top.count * 2 > totalValid && top.count > second.count
        ? "majority"
        : "mixed";
  }

  const boundedBuckets = boundedList(sortedBuckets, MAX_RETAINED_ELF_TALLIES);
  const tallies: ElfMachineTally[] = boundedBuckets.items.map((b) => {
    const locs = b.locations.toList();
    return {
      machine: b.machine,
      cpu_family: b.cpuFamily,
      elf_class: b.elfClass,
      byte_order: b.byteOrder,
      mips_declarations: b.mipsDeclarations,
      count: b.count,
      sample_locations: [...locs.items],
      omitted_locations: locs.omitted,
    };
  });

  return {
    total_valid_headers: totalValid,
    distinct_buckets: sortedBuckets.length,
    omitted_tallies: boundedBuckets.omitted,
    consensus,
    tallies,
  };
};

const isCortexMSramPointer = (sp: number): boolean =>
  (sp & 3) === 0 &&
  ((sp >= 0x20000100 && sp <= 0x40000000) ||
    (sp >= 0x10000100 && sp <= 0x10040000));

const isCortexMRamAddress = (address: number): boolean =>
  (address >= 0x20000000 && address < 0x40000000) ||
  (address >= 0x10000000 && address < 0x10040000);

const guessCortexMBase = (
  { lowestHandler, resetCode, tableOffset }: VectorTableCode,
  totalBytes: number,
):
  | (Pick<CortexMLoadBaseCandidate, "basis"> & {
      readonly base: number;
    })
  | null => {
  for (const win of [0x08000000, 0x10000000, 0x00000000]) {
    if (
      lowestHandler >= win + tableOffset + 8 &&
      resetCode >= win + tableOffset + 8 &&
      resetCode - win < totalBytes
    ) {
      return { base: win, basis: "standard-flash-window" };
    }
  }
  const pageAligned = (lowestHandler - tableOffset) & ~0xffff;
  if (
    pageAligned >= 0 &&
    resetCode >= pageAligned + tableOffset + 8 &&
    resetCode - pageAligned < totalBytes
  ) {
    return { base: pageAligned >>> 0, basis: "page-aligned-minimum-handler" };
  }
  return null;
};

interface VectorTable extends VectorTableCode {
  readonly initialSp: number;
  readonly resetVector: number;
  readonly validVectors: number;
}

const readVectorTable = (bytes: Buffer, offset: number): VectorTable | null => {
  const sp = readUint32At(bytes, offset, true);
  const reset = readUint32At(bytes, offset + 4, true);
  if (!isCortexMSramPointer(sp)) return null;
  if ((reset & 1) !== 1 || reset === 0xffffffff) return null;
  const resetCode = (reset & ~1) >>> 0;
  if (resetCode >= 0x40000000) return null;

  const resetRegion = (resetCode >>> 24) & 0xff;
  for (const reservedIdx of [8, 9, 10]) {
    const word = readUint32At(bytes, offset + reservedIdx * 4, true);
    if (
      word !== 0 &&
      ((word & 1) !== 1 ||
        word === 0xffffffff ||
        ((word >>> 24) & 0xff) !== resetRegion)
    )
      return null;
  }

  let validVectors = 1;
  let lowestHandler = resetCode;
  for (const idx of [2, 3, 11, 14, 15]) {
    const word = readUint32At(bytes, offset + idx * 4, true);
    if (word === 0) continue;
    if ((word & 1) !== 1 || word === 0xffffffff) return null;
    const codeAddr = (word & ~1) >>> 0;
    if (((codeAddr >>> 24) & 0xff) !== resetRegion) {
      if (isCortexMRamAddress(codeAddr)) continue;
      return null;
    }
    validVectors += 1;
    if (codeAddr < lowestHandler) lowestHandler = codeAddr;
  }
  if (validVectors < 2) return null;
  return {
    tableOffset: offset,
    initialSp: sp,
    resetVector: reset,
    resetCode,
    lowestHandler,
    validVectors,
  };
};

const placeVectorTable = (
  table: VectorTable,
  check: FunctionPointerCheck,
  totalBytes: number,
): CortexMLoadBaseCandidate | null => {
  const placed =
    check.status === "placed"
      ? { base: check.evidence.base, basis: "function-pointers" as const }
      : table.tableOffset % PROGRAM_START_STEP_BYTES === 0
        ? guessCortexMBase(table, totalBytes)
        : null;
  if (placed === null) return null;
  return {
    table_file_offset: table.tableOffset,
    base_address: hex32(placed.base),
    vector_table_address: hex32((placed.base + table.tableOffset) >>> 0),
    initial_sp: hex32(table.initialSp),
    reset_vector: hex32(table.resetVector),
    reset_code_address: hex32(table.resetCode),
    valid_exception_vectors: table.validVectors,
    basis: placed.basis,
    function_pointers:
      check.status === "placed"
        ? {
            examined: check.evidence.examined,
            at_function_start: check.evidence.atFunctionStart,
            next_best_base: check.evidence.nextBestBase,
          }
        : null,
  };
};

const startsProgram = (table: VectorTable): boolean =>
  table.tableOffset % PROGRAM_START_STEP_BYTES === 0 &&
  highestVectorTableBase(table) >= 0;

const nextProgramStart = (bytes: Buffer, after: number): number => {
  for (
    let offset = after;
    offset + 64 <= bytes.length;
    offset += PROGRAM_START_STEP_BYTES
  ) {
    const table = readVectorTable(bytes, offset);
    if (table !== null && startsProgram(table)) return offset;
  }
  return bytes.length;
};

export interface CortexMVectorScanResult {
  readonly examined_bytes: number;
  readonly total: number;
  readonly omitted: number;
  readonly items: readonly CortexMLoadBaseCandidate[];
  readonly unchecked_bases: number;
}

export const scanCortexMVectorTableCandidates = async (
  bytes: Buffer,
  limit: number,
  totalBytes: number,
  checkActive?: () => void,
): Promise<CortexMVectorScanResult> => {
  const cap = Math.min(limit, MAX_VECTOR_SCAN_OFFSET);
  const tables: VectorTable[] = [];
  for (let offset = 0; offset + 64 <= cap; offset += VECTOR_TABLE_STEP_BYTES) {
    const table = readVectorTable(bytes, offset);
    if (table !== null) tables.push(table);
  }
  const programAfterTables =
    tables.length === 0
      ? bytes.length
      : nextProgramStart(
          bytes,
          Math.ceil(cap / PROGRAM_START_STEP_BYTES) * PROGRAM_START_STEP_BYTES,
        );
  const collector = new BoundedListCollector<CortexMLoadBaseCandidate>(
    MAX_RETAINED_VECTOR_TABLES,
  );
  // not-an-allowance: total qualifying vector tables across the examined prefix
  let total = 0;
  let uncheckedBases = 0;
  for (const [index, table] of tables.entries()) {
    const examinedEnd =
      tables.find((later, at) => at > index && startsProgram(later))
        ?.tableOffset ?? programAfterTables;
    const check = await checkBaseWithFunctionPointers(
      bytes,
      table,
      {
        start: table.tableOffset,
        examinedEnd,
        end: examinedEnd === bytes.length ? totalBytes : examinedEnd,
      },
      checkActive,
    );
    if (check.status === "too-large") uncheckedBases += 1;
    const hit = placeVectorTable(table, check, totalBytes);
    if (hit === null) continue;
    total += 1;
    collector.push(hit);
  }
  const bounded = collector.toList();
  return {
    examined_bytes: tables.length === 0 ? cap : bytes.length,
    total,
    omitted: bounded.omitted,
    items: [...bounded.items],
    unchecked_bases: uncheckedBases,
  };
};

export interface EspImageHeaderMatch {
  readonly file_offset: number;
  readonly chip_id: number;
  readonly target: string;
  readonly isa: "xtensa" | "riscv";
  readonly entry_point: string;
}

const ESP_IMAGE_PROBE_OFFSETS = [
  ...new Set([0, ...ESP_ROM_BOOTLOADER_OFFSETS]),
];

export const ESP_IMAGE_PROBE_END =
  Math.max(...ESP_IMAGE_PROBE_OFFSETS) + ESP_IMAGE_HEADER_BYTES;

export const scanEspImageHeaders = (
  bytes: Buffer,
  totalBytes: number,
): readonly EspImageHeaderMatch[] => {
  const matches: EspImageHeaderMatch[] = [];
  for (const offset of ESP_IMAGE_PROBE_OFFSETS) {
    if (offset + ESP_IMAGE_HEADER_BYTES > bytes.length) continue;
    const header = bytes.subarray(offset);
    if (recognizeEspImage(header, totalBytes - offset) !== "esp-image")
      continue;
    const chipId = espImageHeaderChipId(header);
    const chip = espChipForId(chipId);
    if (chip === undefined) continue;
    matches.push({
      file_offset: offset,
      chip_id: chipId,
      target: chip.target,
      isa: chip.isa,
      entry_point: hex32(u32(header, 4)),
    });
  }
  return matches;
};
