import { BinaryReader } from "../binaryContainer.js";
import {
  REGF_DIAGNOSTIC_LIMIT,
  type RegfDiagnostic,
  type RegfDiagnosticKind,
  type RegfHiveBinMetadata,
  type RegfHiveMetadata,
  type RegfTraversal,
} from "../formatMetadata/regfHiveMetadata.js";
import { malformedInput, truncatedInput } from "../parseFailure.js";

export const REGF_HIVE_FORMAT = "regf-hive";
export const REGF_BASE_BLOCK_BYTES = 4096;
export const REGF_BIN_ALIGNMENT = 4096;
export const REGF_RECOGNITION_BYTES = 32;

const MAGIC = "regf";
const BIN_MAGIC = "hbin";
const BIN_HEADER_BYTES = 32;
const CELL_HEADER_BYTES = 4;
const CELL_ALIGNMENT = 8;
const WINDOW_BYTES = 64 * 1024;
const CHECKSUM_OFFSET = 508;
const SUPPORTED_MAJOR_VERSION = 1;
const PRIMARY_FILE_TYPE = 0;
const FILE_NAME_OFFSET = 48;
const FILE_NAME_BYTES = 64;
const FILETIME_UNIX_EPOCH = 116_444_736_000_000_000n;
const FILETIME_TICKS_PER_MILLISECOND = 10_000n;
const MAX_DATE_MILLISECONDS = 8_640_000_000_000_000n;

const hiveReader = (bytes: Buffer): BinaryReader =>
  new BinaryReader(bytes, true, REGF_HIVE_FORMAT);

export const hasRegfHiveHeader = (
  prefix: Buffer,
  fileSize: number,
): boolean => {
  if (
    fileSize < REGF_BASE_BLOCK_BYTES ||
    prefix.length < REGF_RECOGNITION_BYTES
  )
    return false;
  if (prefix.toString("latin1", 0, 4) !== MAGIC) return false;
  const reader = hiveReader(prefix);
  return (
    reader.u32(20) === SUPPORTED_MAJOR_VERSION &&
    reader.u32(28) === PRIMARY_FILE_TYPE
  );
};

export const regfBaseChecksum = (baseBlock: Buffer): number => {
  const reader = hiveReader(baseBlock);
  let folded = 0;
  for (let offset = 0; offset < CHECKSUM_OFFSET; offset += 4)
    folded = (folded ^ reader.u32(offset)) >>> 0;
  if (folded === 0xffff_ffff) return 0xffff_fffe;
  return folded === 0 ? 1 : folded;
};

const filetimeText = (filetime: bigint): string | null => {
  if (filetime === 0n) return null;
  const milliseconds =
    (filetime - FILETIME_UNIX_EPOCH) / FILETIME_TICKS_PER_MILLISECOND;
  return milliseconds >= -MAX_DATE_MILLISECONDS &&
    milliseconds <= MAX_DATE_MILLISECONDS
    ? new Date(Number(milliseconds)).toISOString()
    : null;
};

const embeddedFileName = (baseBlock: Buffer): string | null => {
  const field = baseBlock.subarray(
    FILE_NAME_OFFSET,
    FILE_NAME_OFFSET + FILE_NAME_BYTES,
  );
  let length = 0;
  while (length + 1 < field.length && (field[length] || field[length + 1]))
    length += 2;
  if (length === 0) return null;
  try {
    return new TextDecoder("utf-16le", { fatal: true }).decode(
      field.subarray(0, length),
    );
  } catch {
    return null;
  }
};

export interface RegfHiveSource {
  readonly read: (offset: number, length: number) => Promise<Buffer>;
  readonly budgetBytes: number;
  readonly binLimit: number;
}

export interface RegfBinRegion {
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly metadata: RegfHiveBinMetadata;
}

export interface RegfHiveLayout {
  readonly regions: readonly RegfBinRegion[];
  readonly complete: boolean;
  readonly limitations: readonly string[];
  readonly metadata: RegfHiveMetadata;
}

const COVERAGE_GAPS: ReadonlySet<RegfDiagnosticKind> = new Set([
  "unsupported_version",
  "bins_size_unaligned",
  "bins_past_end",
  "trailing_bytes",
  "bad_bin_signature",
  "bad_bin_size",
  "bin_offset_mismatch",
  "bad_cell_size",
  "cell_past_bin",
  "read_budget_exhausted",
  "bin_limit_reached",
]);

class Diagnostics {
  readonly list: RegfDiagnostic[] = [];
  omitted = 0;
  gaps = false;
  readonly #limitations: string[] = [];
  #limitationsOmitted = 0;

  get limitations(): readonly string[] {
    return this.#limitationsOmitted === 0
      ? this.#limitations
      : [
          ...this.#limitations,
          `${String(this.#limitationsOmitted)} further framing problem(s) are not listed.`,
        ];
  }

  add(kind: RegfDiagnosticKind, offset: number, detail: string): void {
    if (COVERAGE_GAPS.has(kind)) {
      this.gaps = true;
      if (this.#limitations.length < REGF_DIAGNOSTIC_LIMIT)
        this.#limitations.push(`${detail} (offset ${String(offset)}).`);
      else this.#limitationsOmitted += 1;
    }
    if (this.list.length < REGF_DIAGNOSTIC_LIMIT)
      this.list.push({ kind, offset, detail: detail.slice(0, 512) });
    else this.omitted += 1;
  }
}

interface ReadBudget {
  remaining: number;
}

interface CellWalk {
  cells: number;
  allocated: number;
  free: number;
  allocatedBytes: number;
  freeBytes: number;
  stoppedAt: number | null;
  exhausted: boolean;
}

const walkCells = async (
  binStart: number,
  binEnd: number,
  source: RegfHiveSource,
  budget: ReadBudget,
  diagnostics: Diagnostics,
): Promise<CellWalk> => {
  const walk: CellWalk = {
    cells: 0,
    allocated: 0,
    free: 0,
    allocatedBytes: 0,
    freeBytes: 0,
    stoppedAt: null,
    exhausted: false,
  };
  let windowStart = 0;
  let window: Buffer = Buffer.alloc(0);
  let windowReader = hiveReader(window);
  let cursor = binStart + BIN_HEADER_BYTES;
  while (cursor < binEnd) {
    if (
      cursor < windowStart ||
      cursor + CELL_HEADER_BYTES > windowStart + window.length
    ) {
      const length = Math.min(WINDOW_BYTES, binEnd - cursor);
      if (length > budget.remaining) {
        walk.exhausted = true;
        walk.stoppedAt = cursor;
        return walk;
      }
      budget.remaining -= length;
      window = await source.read(cursor, length);
      windowReader = hiveReader(window);
      windowStart = cursor;
    }
    const stored = windowReader.i32(cursor - windowStart);
    const size = Math.abs(stored);
    if (size < CELL_ALIGNMENT || size % CELL_ALIGNMENT !== 0) {
      diagnostics.add(
        "bad_cell_size",
        cursor,
        `Cell at offset ${String(cursor)} declares ${String(stored)} bytes, which is not a nonzero multiple of ${String(CELL_ALIGNMENT)}; its hive bin is not walked further`,
      );
      walk.stoppedAt = cursor;
      return walk;
    }
    if (cursor + size > binEnd) {
      diagnostics.add(
        "cell_past_bin",
        cursor,
        `Cell at offset ${String(cursor)} declares ${String(size)} bytes, which end past its hive bin at offset ${String(binEnd)}; the bin is not walked further`,
      );
      walk.stoppedAt = cursor;
      return walk;
    }
    walk.cells += 1;
    if (stored < 0) {
      walk.allocated += 1;
      walk.allocatedBytes += size;
    } else {
      walk.free += 1;
      walk.freeBytes += size;
    }
    cursor += size;
  }
  return walk;
};

const readAllowanceSpent = (budgetBytes: number): string =>
  `artifact_limits.expanded_bytes (${String(budgetBytes)} bytes) ran out; raise it on the next call to read further`;

const examineTail = async (
  start: number,
  fileSize: number,
  source: RegfHiveSource,
  budget: ReadBudget,
  diagnostics: Diagnostics,
): Promise<void> => {
  const bytes = `${String(fileSize - start)} byte(s) after the declared hive bins`;
  let cursor = start;
  while (cursor < fileSize) {
    const length = Math.min(WINDOW_BYTES, fileSize - cursor);
    if (length > budget.remaining) {
      diagnostics.add(
        "trailing_bytes",
        start,
        `${bytes} were not all examined: ${readAllowanceSpent(source.budgetBytes)}. Reading stopped at offset ${String(cursor)}`,
      );
      return;
    }
    budget.remaining -= length;
    const window = await source.read(cursor, length);
    if (window.some((byte) => byte !== 0)) {
      diagnostics.add(
        "trailing_bytes",
        start,
        `${bytes} include data other than zeros and are not decoded`,
      );
      return;
    }
    cursor += length;
  }
  diagnostics.add("trailing_zero_bytes", start, `${bytes} are all zero`);
};

const binPath = (index: number): string =>
  `bins/${String(index).padStart(6, "0")}.hbin`;

export const parseRegfHive = async (
  fileSize: number,
  source: RegfHiveSource,
): Promise<RegfHiveLayout> => {
  if (fileSize < REGF_BASE_BLOCK_BYTES)
    throw truncatedInput(
      REGF_HIVE_FORMAT,
      `Registry hive base block needs ${String(REGF_BASE_BLOCK_BYTES)} bytes, found ${String(fileSize)}`,
      {
        offset: 0,
        field: "base block",
        extent: {
          availableBytes: fileSize,
          requiredBytes: REGF_BASE_BLOCK_BYTES,
        },
      },
    );
  const base = await source.read(0, REGF_BASE_BLOCK_BYTES);
  if (base.toString("latin1", 0, 4) !== MAGIC)
    throw malformedInput(
      REGF_HIVE_FORMAT,
      "Registry hive does not begin with the regf signature",
      { offset: 0, field: "signature" },
    );
  const reader = hiveReader(base);
  const primary = reader.u32(4);
  const secondary = reader.u32(8);
  const filetime = reader.word(12, 64);
  const major = reader.u32(20);
  const minor = reader.u32(24);
  const fileType = reader.u32(28);
  const fileFormat = reader.u32(32);
  const rootCell = reader.u32(36);
  const binsSize = reader.u32(40);
  const stored = reader.u32(CHECKSUM_OFFSET);
  const computed = regfBaseChecksum(base);

  const diagnostics = new Diagnostics();
  if (fileType !== PRIMARY_FILE_TYPE)
    throw malformedInput(
      REGF_HIVE_FORMAT,
      `Registry hive declares file type ${String(fileType)}, not a primary hive`,
      { offset: 28, field: "file type" },
    );
  if (primary !== secondary)
    diagnostics.add(
      "dirty",
      4,
      `Primary sequence ${String(primary)} differs from secondary sequence ${String(secondary)}, so the hive was not cleanly written; transaction logs may hold newer data that this reader does not replay`,
    );
  if (stored !== computed)
    diagnostics.add(
      "checksum_mismatch",
      CHECKSUM_OFFSET,
      `Base block checksum ${String(stored)} differs from the computed ${String(computed)}`,
    );
  if (major !== SUPPORTED_MAJOR_VERSION)
    diagnostics.add(
      "unsupported_version",
      20,
      `Major version ${String(major)} is not version ${String(SUPPORTED_MAJOR_VERSION)}, so hive bins are not walked`,
    );

  const binsEnd = REGF_BASE_BLOCK_BYTES + binsSize;
  if (binsSize % REGF_BIN_ALIGNMENT !== 0)
    diagnostics.add(
      "bins_size_unaligned",
      40,
      `Hive bins data size ${String(binsSize)} is not a multiple of ${String(REGF_BIN_ALIGNMENT)}`,
    );
  if (rootCell >= binsSize)
    diagnostics.add(
      "root_cell_outside_bins",
      36,
      `Root cell offset ${String(rootCell)} lies outside the ${String(binsSize)} bytes of hive bins`,
    );
  if (binsEnd > fileSize)
    diagnostics.add(
      "bins_past_end",
      40,
      `Hive bins data size ${String(binsSize)} ends at offset ${String(binsEnd)}, past the ${String(fileSize)}-byte file`,
    );

  const regions: RegfBinRegion[] = [];
  const totals = { cells: 0, allocated: 0, free: 0 };
  const budget: ReadBudget = {
    remaining: Math.max(0, source.budgetBytes - REGF_BASE_BLOCK_BYTES),
  };
  const limit = Math.min(binsEnd, fileSize);
  let traversal: RegfTraversal =
    major === SUPPORTED_MAJOR_VERSION ? "walked" : "not_walked";
  let cursor = REGF_BASE_BLOCK_BYTES;
  while (
    major === SUPPORTED_MAJOR_VERSION &&
    cursor < limit &&
    traversal === "walked"
  ) {
    if (regions.length >= source.binLimit) {
      traversal = "stopped";
      diagnostics.add(
        "bin_limit_reached",
        cursor,
        `The hive has more than artifact_limits.regf_hive.bin_count (${String(source.binLimit)}) hive bins; the bin at offset ${String(cursor)} and later are not walked. Raise that limit to list them`,
      );
      break;
    }
    if (
      limit - cursor < BIN_HEADER_BYTES ||
      BIN_HEADER_BYTES > budget.remaining
    ) {
      if (limit - cursor >= BIN_HEADER_BYTES) {
        traversal = "budget_exhausted";
        diagnostics.add(
          "read_budget_exhausted",
          cursor,
          `The hive bin at offset ${String(cursor)} was not read: ${readAllowanceSpent(source.budgetBytes)}`,
        );
      } else {
        traversal = "stopped";
        diagnostics.add(
          "bad_bin_size",
          cursor,
          `Only ${String(limit - cursor)} byte(s) remain at offset ${String(cursor)}, fewer than a ${String(BIN_HEADER_BYTES)}-byte hive bin header`,
        );
      }
      break;
    }
    budget.remaining -= BIN_HEADER_BYTES;
    const header = await source.read(cursor, BIN_HEADER_BYTES);
    const binReader = hiveReader(header);
    const size = binReader.u32(8);
    const binOffset = binReader.u32(4);
    const refuse = (kind: RegfDiagnosticKind, detail: string) => {
      traversal = "stopped";
      diagnostics.add(kind, cursor, detail);
    };
    if (header.toString("latin1", 0, 4) !== BIN_MAGIC)
      refuse(
        "bad_bin_signature",
        `Offset ${String(cursor)} does not begin with the hbin signature; no later hive bin is walked`,
      );
    else if (
      size < REGF_BIN_ALIGNMENT ||
      size % REGF_BIN_ALIGNMENT !== 0 ||
      cursor + size > limit
    )
      refuse(
        "bad_bin_size",
        `Hive bin at offset ${String(cursor)} declares ${String(size)} bytes, which is not a whole number of ${String(REGF_BIN_ALIGNMENT)}-byte pages inside the ${String(limit - cursor)} byte(s) that remain; no later hive bin is walked`,
      );
    else if (binOffset !== cursor - REGF_BASE_BLOCK_BYTES)
      refuse(
        "bin_offset_mismatch",
        `Hive bin at offset ${String(cursor)} records its own offset as ${String(binOffset)}, not ${String(cursor - REGF_BASE_BLOCK_BYTES)}; no later hive bin is walked`,
      );
    if (traversal !== "walked") break;
    const walk = await walkCells(
      cursor,
      cursor + size,
      source,
      budget,
      diagnostics,
    );
    totals.cells += walk.cells;
    totals.allocated += walk.allocated;
    totals.free += walk.free;
    if (walk.exhausted) {
      traversal = "budget_exhausted";
      diagnostics.add(
        "read_budget_exhausted",
        walk.stoppedAt ?? cursor,
        `The hive bin at offset ${String(cursor)} was not fully walked: ${readAllowanceSpent(source.budgetBytes)}`,
      );
    }
    regions.push({
      path: binPath(regions.length),
      offset: cursor,
      length: size,
      metadata: {
        kind: "regf-hive-bin",
        index: regions.length,
        file_offset: cursor,
        size,
        bin_offset: binOffset,
        cell_count: walk.cells,
        allocated_cell_count: walk.allocated,
        free_cell_count: walk.free,
        allocated_bytes: walk.allocatedBytes,
        free_bytes: walk.freeBytes,
        cells_examined: walk.stoppedAt === null,
        stopped_at: walk.stoppedAt,
      },
    });
    cursor += size;
  }
  if (fileSize > binsEnd)
    await examineTail(binsEnd, fileSize, source, budget, diagnostics);

  return {
    regions,
    complete: !diagnostics.gaps && traversal === "walked",
    limitations: diagnostics.limitations,
    metadata: {
      kind: "regf-hive",
      file_size: fileSize,
      major_version: major,
      minor_version: minor,
      file_format: fileFormat,
      primary_sequence: primary,
      secondary_sequence: secondary,
      sequences_match: primary === secondary,
      checksum: { stored, computed, matches: stored === computed },
      last_written_filetime: filetime.toString(),
      last_written: filetimeText(filetime),
      embedded_file_name: embeddedFileName(base),
      root_cell_offset: rootCell,
      hive_bins_data_size: binsSize,
      hive_bins_end: binsEnd,
      bin_count: regions.length,
      cell_count: totals.cells,
      allocated_cell_count: totals.allocated,
      free_cell_count: totals.free,
      traversal,
      diagnostics: diagnostics.list,
      diagnostics_omitted: diagnostics.omitted,
    },
  };
};
