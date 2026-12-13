import { BinaryReader } from "../binaryContainer.js";
import { Budget } from "../budget.js";
import { err, ok, type Result } from "../result.js";
import type {
  RegionDecodeFailure,
  RegionDecoder,
} from "../firmware/regionDecoder.js";

/**
 * The compound file binary signature. Windows artifacts such as Jump Lists,
 * Thumbs.db and installer packages start with it, so the magic alone is the
 * recognition fact; whether the rest of the file parses is the reader's
 * question, not classification's.
 */
export const COMPOUND_FILE_MAGIC = "d0cf11e0a1b11ae1";
const COMPOUND_FILE_MAGIC_BYTES = 8;
/** The smallest header worth reading: it ends with the 109-entry DIFAT. */
export const COMPOUND_FILE_HEADER_BYTES = 512;

export const hasCompoundFileSignature = (prefix: Uint8Array): boolean =>
  prefix.length >= COMPOUND_FILE_MAGIC_BYTES &&
  Buffer.from(prefix.subarray(0, COMPOUND_FILE_MAGIC_BYTES)).toString("hex") ===
    COMPOUND_FILE_MAGIC;

/** Fixed whole-file ceiling. The directory and allocation tables are read
 * whole; stream contents are not, so this bounds the container itself.
 */
export const COMPOUND_FILE_MAX_BYTES = 512 * 1024 * 1024;

/** Fixed facts for the limits this format refuses on, by `boundary`. */
export const COMPOUND_FILE_FIXED_LIMITS = new Map<
  NonNullable<RegionDecodeFailure["boundary"]>,
  { readonly name: string; readonly limit: number; readonly unit: string }
>([
  [
    "file-size",
    {
      name: "The compound file whole-file allowance",
      limit: COMPOUND_FILE_MAX_BYTES,
      unit: "bytes",
    },
  ],
  [
    "capacity",
    {
      name: "The compound file directory-entry allowance",
      limit: 1_048_576,
      unit: "entries",
    },
  ],
]);

/** Sector ids are 32-bit; these three values are markers rather than sectors. */
export const CFB_FREE_SECTOR = 0xffff_ffff;
export const CFB_END_OF_CHAIN = 0xffff_fffe;
export const CFB_FAT_SECTOR = 0xffff_fffd;
const CFB_DIFAT_SECTOR = 0xffff_fffc;
const SECTOR_MARKERS = new Set([
  CFB_FREE_SECTOR,
  CFB_END_OF_CHAIN,
  CFB_FAT_SECTOR,
  CFB_DIFAT_SECTOR,
]);

/**
 * Deepest storage nesting the directory walk follows. Every level embeds its
 * ancestors in each descendant's path, so an unbounded acyclic chain of
 * storages would let a small admitted file demand quadratic path work.
 */
const MAX_TREE_DEPTH = 64;

/**
 * Directory entries the parser will materialize. The directory stream, its
 * copy and one parsed entry per 128 bytes are retained together, so this caps
 * the representation at roughly 1M entries rather than letting a valid but
 * pathologically large version-3 directory consume several GiB.
 */
const MAX_DIRECTORY_ENTRIES = 1_048_576;

/**
 * Total characters of directory paths one parse retains. Deep nesting plus many
 * children multiplies its ancestors into each descendant's path, so this bounds
 * the representation even though every individual path is short. The reader
 * charges its own rebuilt paths against the same allowance so the two views of
 * the directory cannot retain more than it.
 */
export const COMPOUND_FILE_PATH_ALLOWANCE = 32 * 1024 * 1024;
const MAX_PATH_BYTES = COMPOUND_FILE_PATH_ALLOWANCE;

/** Header field offsets; all are relative to the start of the file. */
const HEADER = {
  majorVersion: 0x1a,
  byteOrder: 0x1c,
  sectorShift: 0x1e,
  miniSectorShift: 0x20,
  directorySectorCount: 0x28,
  fatSectorCount: 0x2c,
  firstDirectorySector: 0x30,
  miniStreamCutoff: 0x38,
  firstMiniFatSector: 0x3c,
  miniFatSectorCount: 0x40,
  firstDifatSector: 0x44,
  difatSectorCount: 0x48,
  difatEntries: 0x4c,
} as const;
const DIFAT_ENTRIES_IN_HEADER = 109;
const CFB_BYTE_ORDER_MARK = 0xfffe;

/** Directory entry field offsets; all are relative to the entry start. */
const DIRECTORY_ENTRY_BYTES = 128;
const ENTRY = {
  nameLength: 0x40,
  objectType: 0x42,
  colorFlag: 0x43,
  leftSibling: 0x44,
  rightSibling: 0x48,
  child: 0x4c,
  startingSector: 0x74,
  streamSize: 0x78,
} as const;
const ENTRY_NAME_BYTES = 64;

export type CompoundFileEntryType =
  | "unknown"
  | "storage"
  | "stream"
  | "root-storage";

/** Entry zero is the carrier. Only declared type zero denotes an unused slot. */
export const isCompoundFileMember = (
  index: number,
  declaredType: number,
): boolean => index !== 0 && declaredType !== 0;

export interface CompoundFileDirectoryEntry {
  /** Zero-based ordinal of this entry in the directory stream. */
  readonly index: number;
  /**
   * Names from the root storage down, joined by `/`; `null` when the entry is
   * not reachable from the root storage through the directory tree, or when a
   * name on that chain is not a safe path component. In the latter case the
   * tree walk stops naming descendants rather than fabricating a hierarchy.
   */
  readonly path: string | null;
  /** The declared name, or `null` when its length or encoding is invalid. */
  readonly name: string | null;
  /**
   * This entry's declared name as one plain path component, or `null` when the
   * name cannot be one. The raw `name` may read as several components (`a/b`),
   * a parent step, or carry a NUL, so a consumer that places this entry under
   * its parent must use this component instead of the raw name. It is present
   * even when `path` is null: an ancestor's unusable name or the cumulative
   * allowance stops naming a path, not the entry's own name from naming a
   * member of the storage that owns it.
   */
  readonly component: string | null;
  readonly type: CompoundFileEntryType;
  /**
   * The type byte exactly as declared, before it is mapped. `0` is an
   * unallocated slot; a value past it that maps to `unknown` is a record whose
   * declared type the format does not define.
   */
  readonly declaredType: number;
  /** The entry this one is listed under, or `null` for the root and orphans. */
  readonly parentIndex: number | null;
  /** Declared tree links, kept as facts even when they point outside the table. */
  readonly leftSibling: number | null;
  readonly rightSibling: number | null;
  readonly child: number | null;
  /** Sector the stream or storage starts at; markers are reported as `null`. */
  readonly startingSector: number | null;
  /** Declared stream length. A storage's own stream is the mini stream. */
  readonly streamSize: number;
  /**
   * False when a version-4 entry declares more bytes than a JavaScript number
   * carries exactly; `streamSize` then holds the largest safe integer.
   */
  readonly streamSizeRepresentable: boolean;
  /**
   * Where the bytes live: the FAT chain, the mini FAT inside the root storage's
   * stream, or nowhere when the entry declares no bytes. Null means the
   * record has no allocation semantics or its allocation class is unknown.
   */
  readonly storage: "fat" | "mini" | "empty" | null;
  /** True when the entry's FAT chain occupies consecutive sectors. */
  readonly contiguous: boolean | null;
  /**
   * True when the chain reaches a sector already owned by the FAT, DIFAT,
   * mini FAT or directory. Those bytes belong to container structure.
   * Null means the inspection allowance left the chain unchecked.
   */
  readonly structuralOverlap: boolean | null;
  /**
   * True when the chain reaches a sector an earlier entry's chain already owns,
   * so publishing these bytes would present one range under two identities.
   * Null means the inspection allowance left the chain unchecked.
   */
  readonly sharedOverlap: boolean | null;
  /** File offset of the first sector, only when the chain is contiguous. */
  readonly byteOffset: number | null;
  /**
   * Why a FAT stream has no byte range, when the chain itself is at fault:
   * a start marker with declared bytes, a walk that ended before the declared
   * size (cyclic, or leaving the file), or the visit budget. `null` when the
   * chain resolved or is not a FAT chain.
   */
  readonly chainProblem: CompoundFileChainProblem | null;
}

export type CompoundFileChainProblem = "marker-start" | "incomplete" | "budget";

export interface CompoundFileMetadata {
  readonly kind: "compound-file";
  readonly major_version: number;
  readonly sector_bytes: number;
  /**
   * Declared mini sector size, or null when the header's shift names a size
   * past the representable offset bound. Zero would be a fabricated fact.
   */
  readonly mini_sector_bytes: number | null;
  readonly fat_sector_count: number;
  readonly difat_sector_count: number;
  readonly directory_entry_count: number;
  readonly stream_count: number;
  readonly storage_count: number;
  readonly root_storage_count: number;
  readonly unallocated_entry_count: number;
  readonly orphan_entry_count: number;
  /** Directory entries whose declared type is not one the format defines. */
  readonly unreadable_entry_count: number;
  /** Streams whose FAT chain is broken, cyclic or leaves the declared file. */
  readonly broken_chain_count: number;
  /** Sectors declared in the header that its allocation tables do not list. */
  readonly unlisted_fat_sector_count: number;
}

export interface CompoundFileImage {
  readonly metadata: CompoundFileMetadata;
  readonly entries: readonly CompoundFileDirectoryEntry[];
  readonly limitations: readonly string[];
}

const failure = (
  message: string,
  boundary?: RegionDecodeFailure["boundary"],
): RegionDecodeFailure => ({
  kind: "malformed",
  message,
  ...(boundary === undefined ? {} : { boundary }),
});

const limit = (
  message: string,
  boundary?: RegionDecodeFailure["boundary"],
): RegionDecodeFailure => ({
  kind: "limit",
  message,
  ...(boundary === undefined ? {} : { boundary }),
});

const isMarker = (sector: number): boolean => SECTOR_MARKERS.has(sector);

const sectorOf = (sector: number, sectorBytes: number): number =>
  (sector + 1) * sectorBytes;

interface ChainWalk {
  /**
   * The sectors reached from this start, as a view into one walk's array so a
   * cached tail costs no copy.
   */
  readonly sectors: Uint32Array;
  readonly broken: boolean;
  /** True when the aggregate visit budget, not the table, ended the walk. */
  readonly budgetHit: boolean;
}

/**
 * Walk one allocation chain, bounded by the sector count and rejecting a
 * revisisted sector, so a corrupt table cannot loop or read past the file.
 *
 * Shared across every entry of one parse: many entries can name the same start
 * sector or merge into a chain an earlier entry already walked, so the result
 * is memoized per start sector. Without that, a file with N entries aliasing one
 * long chain costs O(N × chain) sector visits; with it, each chain is walked
 * once and shared.
 */
class ChainTable {
  readonly #walks = new Map<number, ChainWalk>();
  readonly budget: Budget;

  constructor(
    readonly fat: Uint32Array,
    readonly sectorBytes: number,
    readonly fileBytes: number,
    visitBudget: number,
  ) {
    this.budget = new Budget(visitBudget);
  }

  walk(start: number): ChainWalk {
    const cached = this.#walks.get(start);
    if (cached !== undefined) return cached;
    const visitedHere: number[] = [];
    const seen = new Set<number>();
    const sectorCount = this.fat.length;
    let sector = start;
    let broken = true;
    let budgetHit = false;
    for (;;) {
      if (sector === CFB_END_OF_CHAIN) {
        broken = false;
        break;
      }
      if (
        sector >= sectorCount ||
        isMarker(sector) ||
        seen.has(sector) ||
        sectorOf(sector, this.sectorBytes) + this.sectorBytes > this.fileBytes
      )
        break;
      // An aggregate budget keeps a file with many entries that each name a
      // fresh long chain from multiplying out into unbounded work; the cap is
      // a multiple of the file's own sector count so a legitimate file never
      // reaches it.
      if (!this.budget.tryCharge(1)) {
        budgetHit = true;
        break;
      }
      seen.add(sector);
      visitedHere.push(sector);
      sector = this.fat[sector] as number;
    }
    const sectors = Uint32Array.from(visitedHere);
    // Every sector on the walk shares the walk's outcome: if it reached the
    // end marker, so does the suffix starting at any of them; if it broke,
    // each suffix breaks at the same later sector. Caching that suffix as a
    // view keeps one array per walk instead of a copy per visited sector.
    const result: ChainWalk = {
      sectors,
      broken: broken || budgetHit,
      budgetHit,
    };
    this.#walks.set(start, result);
    for (let position = 1; position < sectors.length; position += 1) {
      const walked = sectors[position] as number;
      if (!this.#walks.has(walked))
        this.#walks.set(walked, {
          sectors: sectors.subarray(position),
          broken: result.broken,
          budgetHit,
        });
    }
    return result;
  }
}

const entryTypeOf = (raw: number): CompoundFileEntryType | null => {
  switch (raw) {
    case 0:
      return "unknown";
    case 1:
      return "storage";
    case 2:
      return "stream";
    case 5:
      return "root-storage";
    default:
      return null;
  }
};

/** A directory name is UTF-16LE, terminated, and at most 31 characters. */
const nameOf = (
  directory: BinaryReader,
  base: number,
): { readonly name: string | null; readonly problem: string | null } => {
  const nameLength = directory.u16(base + ENTRY.nameLength);
  if (nameLength === 0) return { name: null, problem: null };
  if (nameLength > ENTRY_NAME_BYTES || nameLength % 2 !== 0)
    return {
      name: null,
      problem: `declares a ${String(nameLength)}-byte name, which is not an even length within ${String(ENTRY_NAME_BYTES)} bytes`,
    };
  const bytes = directory.range(base, nameLength, "directory entry name");
  if (bytes[nameLength - 1] !== 0 || bytes[nameLength - 2] !== 0)
    return {
      name: null,
      problem: "declares a name that does not end with a NUL terminator",
    };
  const decoded = Buffer.from(bytes.subarray(0, nameLength - 2)).toString(
    "utf16le",
  );
  // A lone UTF-16 surrogate has no valid UTF-8 encoding, so a filesystem
  // handed this name would refuse or silently replace it. Report it as a
  // name that cannot be a path component while keeping the declared text.
  if (
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/.test(
      decoded,
    )
  )
    return {
      name: decoded,
      problem: "declares a name with an unpaired UTF-16 surrogate",
    };
  // The name is a single path component. A name that would read as two
  // components, as a parent step, or that carries a NUL is kept as the raw
  // declared text but cannot name a path, so callers project it instead of
  // aborting the inventory on a normalized-path failure.
  if (
    decoded.includes("\0") ||
    decoded.includes("/") ||
    decoded === "." ||
    decoded === ".."
  )
    return {
      name: decoded,
      problem: "declares a name that is not a single safe path component",
    };
  return { name: decoded, problem: null };
};

/**
 * Parse a compound file's header, allocation tables and directory entries.
 *
 * Only the container is established: each entry's declared name, type, size and
 * allocation location, and whether its chain is intact. No artifact-specific
 * stream is interpreted here, so a Jump List's DestList, a shell link's
 * target and any thumbnail bytes remain opaque in this step.
 */
export const parseCompoundFile = (
  bytes: Uint8Array,
): Result<CompoundFileImage, RegionDecodeFailure> => {
  if (bytes.length < COMPOUND_FILE_HEADER_BYTES)
    return err(
      failure(
        `file is ${String(bytes.length)} bytes, shorter than the ${String(COMPOUND_FILE_HEADER_BYTES)}-byte header`,
      ),
    );
  if (!hasCompoundFileSignature(bytes))
    return err(failure("file does not begin with the compound file signature"));

  const limitations: string[] = [];
  const header = new BinaryReader(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    true,
    "compound-file",
  );
  const byteOrder = header.u16(HEADER.byteOrder);
  if (byteOrder !== CFB_BYTE_ORDER_MARK)
    return err(
      failure(
        `header declares byte order ${byteOrder.toString(16)}, not the 0xfffe mark`,
      ),
    );

  const majorVersion = header.u16(HEADER.majorVersion);
  if (majorVersion !== 3 && majorVersion !== 4)
    return err(
      failure(
        `header declares major version ${String(majorVersion)}; only versions 3 and 4 are supported`,
      ),
    );

  const sectorShift = header.u16(HEADER.sectorShift);
  const expectedShift = majorVersion === 3 ? 9 : 12;
  if (sectorShift !== expectedShift)
    return err(
      failure(
        `header declares version ${String(majorVersion)} with a sector shift of ${String(sectorShift)}; version ${String(majorVersion)} uses ${String(expectedShift)}`,
      ),
    );
  const sectorBytes = 1 << sectorShift;
  const miniSectorShift = header.u16(HEADER.miniSectorShift);
  if (miniSectorShift !== 6) {
    limitations.push(
      `header declares a mini sector shift of ${String(miniSectorShift)} rather than 6, so mini stream offsets are not 64 bytes and are not resolved`,
    );
  }
  // JavaScript's `<<` is a signed 32-bit operation and masks its count, so a
  // declared shift of 31 would publish a negative offset that the metadata
  // schema rejects. `Math.pow` keeps every power of two the schema's
  // safe-integer bound can carry, so a representable declared size is never
  // replaced by zero; a shift whose size would exceed that bound stays unknown.
  const miniSectorBytes =
    miniSectorShift >= 0 && miniSectorShift <= 52
      ? Math.pow(2, miniSectorShift)
      : null;
  if (miniSectorBytes === null)
    limitations.push(
      `header declares a mini sector shift of ${String(miniSectorShift)}, whose size exceeds the representable offset bound; the mini sector size is unknown`,
    );

  const declaredFatSectors = header.u32(HEADER.fatSectorCount);
  const declaredDifatSectors = header.u32(HEADER.difatSectorCount);
  const firstDirectorySector = header.u32(HEADER.firstDirectorySector);
  const miniStreamCutoff = header.u32(HEADER.miniStreamCutoff);
  // CFB fixes this field at 4096. A declared value below it would classify
  // small streams as FAT-backed, so their mini-sector indexes could be read as
  // ordinary sector numbers and resolve to unrelated bytes.
  const cutoffValid = miniStreamCutoff === 4096;
  if (!cutoffValid)
    limitations.push(
      `header declares a mini stream cutoff of ${String(miniStreamCutoff)} rather than the fixed 4096; stream allocation is left unresolved`,
    );
  const firstMiniFatSector = header.u32(HEADER.firstMiniFatSector);
  const declaredMiniFatSectors = header.u32(HEADER.miniFatSectorCount);
  const firstDifatSector = header.u32(HEADER.firstDifatSector);
  const directorySectorCount = header.u32(HEADER.directorySectorCount);
  if (majorVersion === 3 && directorySectorCount !== 0)
    limitations.push(
      `header declares ${String(directorySectorCount)} directory sectors, a field version 3 does not define; it was ignored`,
    );
  if (majorVersion === 4 && directorySectorCount === 0)
    limitations.push(
      "header declares no directory sector, a field version 4 requires",
    );

  const sectorCount = Math.floor(bytes.length / sectorBytes) - 1;
  if (sectorCount <= 0)
    return err(
      failure(
        `file is ${String(bytes.length)} bytes, which holds no whole ${String(sectorBytes)}-byte sector after the header`,
      ),
    );

  // Collect FAT sector ids: 109 inline, then the DIFAT chain. Free slots are
  // skipped, which would compact a later id into an earlier block ordinal, so
  // the gap is tracked and charged to the block the id actually occupies.
  let fatOrdinal = 0;
  const fatSectorIds: number[] = [];
  const fatBlockOrdinals: number[] = [];
  const fatIdOf = (sector: number): void => {
    if (sector !== CFB_FREE_SECTOR) {
      fatSectorIds.push(sector);
      fatBlockOrdinals.push(fatOrdinal);
    }
    fatOrdinal += 1;
  };
  for (let index = 0; index < DIFAT_ENTRIES_IN_HEADER; index += 1)
    fatIdOf(header.u32(HEADER.difatEntries + index * 4));
  const difatSectors: number[] = [];
  let difatSector = firstDifatSector;
  const seenDifat = new Set<number>();
  let difatCutShort = false;
  while (difatSector !== CFB_END_OF_CHAIN && difatSector !== CFB_FREE_SECTOR) {
    if (
      difatSector >= sectorCount ||
      seenDifat.has(difatSector) ||
      difatSectors.length >= declaredDifatSectors
    ) {
      limitations.push(
        `the DIFAT chain leaves the declared file or repeats a sector at ${String(difatSector)}; ${String(difatSectors.length)} of ${String(declaredDifatSectors)} DIFAT sector(s) were read`,
      );
      difatCutShort = true;
      break;
    }
    seenDifat.add(difatSector);
    difatSectors.push(difatSector);
    const offset = sectorOf(difatSector, sectorBytes);
    const difat = new BinaryReader(
      Buffer.from(bytes.buffer, bytes.byteOffset + offset, sectorBytes),
      true,
      "compound-file",
    );
    const perSector = sectorBytes / 4 - 1;
    for (let index = 0; index < perSector; index += 1) {
      const sector = difat.u32(index * 4);
      // A malformed chain can name far more FAT sectors than the file holds.
      // Bound the collection while it grows rather than after the whole chain:
      // a near-ceiling v3 file would otherwise retain tens of millions of ids
      // before the count check ran.
      if (sector !== CFB_FREE_SECTOR && fatSectorIds.length >= sectorCount)
        return err(
          failure(
            `DIFAT names more than the ${String(sectorCount)} FAT sector(s) the file holds`,
          ),
        );
      fatIdOf(sector);
    }
    difatSector = difat.u32(perSector * 4);
  }
  if (!difatCutShort && difatSectors.length !== declaredDifatSectors)
    limitations.push(
      `header declares ${String(declaredDifatSectors)} DIFAT sector(s) but the chain holds ${String(difatSectors.length)}`,
    );

  const entriesPerSector = sectorBytes / 4;
  // A malformed DIFAT can repeat sector ids, so the table is bounded by the
  // sectors the file actually holds rather than by the DIFAT's own count.
  if (fatSectorIds.length > sectorCount)
    return err(
      failure(
        `DIFAT names ${String(fatSectorIds.length)} FAT sector(s), more than the ${String(sectorCount)} sector(s) the file holds`,
      ),
    );
  // Only ceil(sectorCount / entriesPerSector) blocks can describe a physical
  // sector, so a longer list is duplicates of blocks already read. Expanding
  // every id would allocate a cell per listed block and let a near-ceiling
  // malformed file reserve hundreds of MiB for cells no chain can reach.
  const fatBlockLimit = Math.ceil(sectorCount / entriesPerSector);
  const excessFatBlocks = Math.max(0, fatSectorIds.length - fatBlockLimit);
  // DIFAT order defines which FAT indexes each sector supplies, so a block is
  // kept at the ordinal its DIFAT slot declares: skipping a free slot would
  // compact a later id into an earlier block and make every chain it resolves
  // use the wrong FAT cells. A free slot leaves its cells as markers, and so
  // does a repeated or out-of-file id.
  const fat = new Uint32Array(
    Math.min(fatOrdinal, fatBlockLimit) * entriesPerSector,
  );
  fat.fill(CFB_FREE_SECTOR);
  let unlistedFatSectors = 0;
  // Only a block this loop actually filled is a usable FAT sector: a repeated,
  // out-of-file or DIFAT-owned id is rejected below and must not be counted as
  // one in `fat_sector_count` just because a DIFAT slot named it.
  let fatBlocksUsed = 0;
  const seenFatSectors = new Set<number>();
  fatSectorIds.forEach((sector, listed) => {
    // A block the DIFAT chain itself occupies is container structure, not FAT
    // cells: the last word of a DIFAT sector is simultaneously a FAT cell, so
    // reading it as one would let an ENDOFCHAIN pointer make an arbitrary
    // sector look like a complete stream.
    const usable =
      sector < sectorCount &&
      !isMarker(sector) &&
      !seenDifat.has(sector) &&
      !seenFatSectors.has(sector);
    if (!usable) {
      unlistedFatSectors += 1;
      return;
    }
    seenFatSectors.add(sector);
    const blockStart = (fatBlockOrdinals[listed] as number) * entriesPerSector;
    if (blockStart >= fat.length) return;
    const offset = sectorOf(sector, sectorBytes);
    const sectorView = new BinaryReader(
      Buffer.from(bytes.buffer, bytes.byteOffset + offset, sectorBytes),
      true,
      "compound-file",
    );
    for (let index = 0; index < entriesPerSector; index += 1)
      fat[blockStart + index] = sectorView.u32(index * 4);
    fatBlocksUsed += 1;
  });
  const lastListedBlock =
    fatSectorIds.length === 0
      ? 0
      : (fatBlockOrdinals[fatSectorIds.length - 1] as number) + 1;
  const table = fat.subarray(
    0,
    Math.min(lastListedBlock, fatBlockLimit) * entriesPerSector,
  );
  const fatGapBlocks = lastListedBlock - fatSectorIds.length;
  if (fatGapBlocks > 0)
    limitations.push(
      `the DIFAT leaves ${String(fatGapBlocks)} free slot(s) before a listed FAT sector; the affected FAT blocks are left unread rather than shifting a later sector into an earlier block ordinal`,
    );
  if (fatSectorIds.length !== declaredFatSectors)
    limitations.push(
      `header declares ${String(declaredFatSectors)} FAT sector(s) but the DIFAT lists ${String(fatSectorIds.length)}`,
    );
  if (excessFatBlocks !== 0)
    limitations.push(
      `the DIFAT lists ${String(excessFatBlocks)} FAT sector(s) beyond the ${String(fatBlockLimit)} block(s) that can describe a sector of this ${String(sectorCount)}-sector file; those blocks address no physical sector and were not expanded`,
    );
  // The field counts header-declared sectors absent from the allocation
  // tables, so a declared-but-never-listed sector belongs here beside the ids
  // that were listed and unusable.
  const missingFatSectors = Math.max(
    0,
    declaredFatSectors - fatSectorIds.length,
  );
  if (missingFatSectors !== 0 || unlistedFatSectors !== 0) {
    const parts = [
      ...(unlistedFatSectors === 0
        ? []
        : [
            `${String(unlistedFatSectors)} declared FAT sector(s) lie outside the file or are already owned by the DIFAT chain and were not read`,
          ]),
      ...(missingFatSectors === 0
        ? []
        : [
            `${String(missingFatSectors)} header-declared FAT sector(s) are absent from the DIFAT`,
          ]),
    ];
    limitations.push(parts.join("; "));
  }
  if (table.length === 0)
    return err(failure("the header lists no FAT sector within the file"));

  // One chain cache for the whole parse: the directory, the mini FAT, the root
  // storage's mini stream and every member stream share it. Charge the walks
  // and stream checks against one bound. Well-formed chains are disjoint, so
  // they fit even with all four per-sector validation and ownership passes.
  const chains = new ChainTable(
    table,
    sectorBytes,
    bytes.length,
    Math.max(1024, sectorCount * 8),
  );

  // The directory stream is a FAT chain; its sectors hold the entries.
  const directoryChain = chains.walk(firstDirectorySector);
  if (directoryChain.broken)
    return err(
      failure(
        `the directory chain starting at sector ${String(firstDirectorySector)} is broken or leaves the file`,
      ),
    );
  if (directoryChain.sectors.length === 0)
    return err(failure("the directory stream holds no sector"));
  // A directory chain that runs through allocation-table sectors would let
  // FAT cells be read as object types and names, so the whole interpretation is
  // rejected rather than reported as a partial directory.
  if (
    directoryChain.sectors.some(
      (sector) => seenFatSectors.has(sector) || seenDifat.has(sector),
    )
  )
    return err(
      failure(
        `the directory chain starting at sector ${String(firstDirectorySector)} reuses a FAT or DIFAT sector`,
      ),
    );
  // A mini-FAT chain is container structure too: a stream that reaches one of
  // its sectors would publish allocation cells as member bytes.
  const miniFatChain = chains.walk(firstMiniFatSector);
  if (declaredMiniFatSectors !== 0 || miniFatChain.sectors.length !== 0) {
    if (miniFatChain.broken)
      limitations.push(
        `the mini FAT chain starting at sector ${String(firstMiniFatSector)} is broken or leaves the file`,
      );
    if (miniFatChain.sectors.length !== declaredMiniFatSectors)
      limitations.push(
        `header declares ${String(declaredMiniFatSectors)} mini FAT sector(s) but the chain holds ${String(miniFatChain.sectors.length)}`,
      );
  }
  // A mini-FAT chain and the directory chain that start at or reach the same
  // sector would each read that sector as a different structure: the directory
  // walk would decode mini-FAT cells as entry names, or the reverse. Reject
  // the interpretation as a conflict rather than publish one of the two.
  const directorySectors = new Set<number>(directoryChain.sectors);
  if (
    miniFatChain.sectors.length !== 0 &&
    miniFatChain.sectors.some((sector) => directorySectors.has(sector))
  )
    limitations.push(
      "the mini FAT chain shares sectors with the directory chain; both claim the same bytes as different structures, so mini stream contents are not resolved",
    );
  if (
    miniFatChain.sectors.some(
      (sector) => seenFatSectors.has(sector) || seenDifat.has(sector),
    )
  )
    limitations.push(
      "the mini FAT chain shares sectors with a FAT or DIFAT allocation table; those sectors cannot establish mini stream contents",
    );
  // The FAT, the DIFAT, the directory and the mini FAT are container
  // structure, not content, so a stream whose chain reaches one of those
  // sectors is published as an unresolved range instead of as that structure's
  // bytes.
  const structuralSectors = new Set<number>([
    ...seenFatSectors,
    ...difatSectors,
    ...directoryChain.sectors,
    ...miniFatChain.sectors,
  ]);
  if (
    majorVersion === 4 &&
    directorySectorCount !== 0 &&
    directoryChain.sectors.length !== directorySectorCount
  )
    limitations.push(
      `header declares ${String(directorySectorCount)} directory sector(s) but its chain holds ${String(directoryChain.sectors.length)}`,
    );

  // The chain's sectors, the image copy and one RawEntry per 128 bytes are all
  // retained, so a structurally valid directory that fills most of the 512 MiB
  // ceiling would cost several GiB. Refuse it as a modeled limit before the
  // copy is allocated, not after.
  const plannedEntryCount = Math.floor(
    (directoryChain.sectors.length * sectorBytes) / DIRECTORY_ENTRY_BYTES,
  );
  // The directory stream is copied out of the image only after the ceiling is
  // checked, so a file near the 512 MiB admission ceiling is refused without
  // first allocating an equally large directory buffer beside the image.
  if (plannedEntryCount > MAX_DIRECTORY_ENTRIES)
    return err(
      limit(
        `the directory stream holds ${String(plannedEntryCount)} entries, more than the ${String(MAX_DIRECTORY_ENTRIES)}-entry allowance`,
        "capacity",
      ),
    );
  const directoryBytes = new Uint8Array(
    directoryChain.sectors.length * sectorBytes,
  );
  directoryChain.sectors.forEach((sector, position) => {
    const offset = sectorOf(sector, sectorBytes);
    directoryBytes.set(
      bytes.subarray(offset, offset + sectorBytes),
      position * sectorBytes,
    );
  });

  const directory = new BinaryReader(
    Buffer.from(
      directoryBytes.buffer,
      directoryBytes.byteOffset,
      directoryBytes.byteLength,
    ),
    true,
    "compound-file",
  );
  const entryCount = Math.floor(directoryBytes.length / DIRECTORY_ENTRY_BYTES);
  if (entryCount > MAX_DIRECTORY_ENTRIES)
    return err(
      limit(
        `the directory stream holds ${String(entryCount)} entries, more than the ${String(MAX_DIRECTORY_ENTRIES)}-entry allowance`,
        "capacity",
      ),
    );
  const raw = Array.from({ length: entryCount }, (_, index) =>
    readEntry(directory, index, majorVersion),
  );
  // Count every entry-derived fact in one pass: a directory can hold up to
  // 1,048,576 entries, and independent `.filter().length` calls would each
  // allocate a temporary array over the whole set.
  let streamCount = 0;
  let storageCount = 0;
  let rootStorageCount = 0;
  let unallocatedCount = 0;
  let unreadableCount = 0;
  for (const entry of raw) {
    if (entry.type === "stream") streamCount += 1;
    else if (entry.type === "storage") storageCount += 1;
    else if (entry.type === "root-storage") rootStorageCount += 1;
    if (entry.declaredType === 0) unallocatedCount += 1;
    if (!entry.definedType) unreadableCount += 1;
  }
  for (const problem of new Set(
    raw.map((entry) => entry.nameProblem).filter((text) => text !== null),
  ))
    limitations.push(`directory entry ${problem}`);
  if (unreadableCount !== 0)
    limitations.push(
      `${String(unreadableCount)} directory entr(ies) declare an object type the format does not define; they are listed without a role`,
    );

  // CFB fixes the root storage at directory entry 0; a later type-5 record is
  // an extra root, and following it would present an arbitrary storage's child
  // tree as the canonical hierarchy.
  const extraRoots = raw.filter(
    (entry, index) => index !== 0 && entry.type === "root-storage",
  ).length;
  if (extraRoots !== 0)
    limitations.push(
      `${String(extraRoots)} directory entr(ies) outside entry 0 declare a root storage; the format fixes the root at entry 0, so their subtrees are not presented as the hierarchy`,
    );
  const rootIndex = raw.length > 0 && raw[0]?.type === "root-storage" ? 0 : -1;
  if (rootIndex === -1)
    return err(
      failure(
        raw.some((entry) => entry.type === "root-storage")
          ? "directory entry 0 is not the root storage the format fixes there"
          : "the directory stream holds no root storage entry",
      ),
    );

  // Walk each storage's red-black tree so every reachable entry is named by its
  // path. A cycle or a link outside the table is reported, not followed.
  const parents = new Map<number, number>();
  const paths = new Map<number, string>();
  // The name each entry can contribute as one path component. A consumer that
  // places a member under its parent needs this fact: rebuilding a path from
  // the raw `name` would treat a rejected `a/b` as two components.
  const components = new Map<number, string>();
  const visited = new Set<number>();
  let cycleCount = 0;
  let depthLimited = 0;
  // Deep nesting multiplies into every descendant path: 64 levels of
  // maximum-length names describe about 2 KiB per leaf, so a million children
  // would retain gigabytes of strings the metadata is not worth. The allowance
  // is charged while a path is built, before it is retained, so the strings
  // held never exceed it; an entry past the allowance keeps its own facts but
  // no path, and so do its descendants, which have no prefix to extend.
  let pathBytes = 0;
  let pathBudgetHit = 0;
  const visit = (
    index: number,
    parent: number,
    prefix: string | null,
  ): void => {
    // An explicit stack keeps a long sibling chain from nesting one call per
    // entry; a malformed tree can hold far more than the call stack allows.
    type PendingLink = {
      index: number;
      parent: number;
      referringEntry: number;
      prefix: string | null;
      depth: number;
      chainNamed: boolean;
    };
    const pending: PendingLink[] = [
      {
        index,
        parent,
        referringEntry: parent,
        prefix,
        depth: 0,
        chainNamed: true,
      },
    ];
    while (pending.length > 0) {
      const next = pending.pop() as PendingLink;
      const entryIndex = next.index;
      if (entryIndex >= entryCount) {
        limitations.push(
          `directory entry ${String(next.referringEntry)} links to entry ${String(entryIndex)}, which is outside the ${String(entryCount)} entries the directory stream holds`,
        );
        continue;
      }
      if (visited.has(entryIndex)) {
        cycleCount += 1;
        continue;
      }
      visited.add(entryIndex);
      parents.set(entryIndex, next.parent);
      const entry = raw[entryIndex] as RawEntry;
      // A name that is not one safe component (a `/`, `.`, `..`, a NUL, an
      // unpaired surrogate) cannot name a path. Its own facts stay, but it and
      // everything below it are left unnamed instead of projecting
      // `foo/bar` as two components or handing descendants their grandparent's
      // prefix. `descendantsNamed` marks that carry so descendants inherit it.
      const component =
        entry.name === null || entry.nameProblem !== null ? null : entry.name;
      // A child is listed where the tree put its parent only when every name on
      // the chain is usable; an unusable name stops naming its whole subtree.
      const descendantsNamed = next.chainNamed && component !== null;
      if (component !== null) components.set(entryIndex, component);
      const path = !descendantsNamed
        ? null
        : next.prefix === null
          ? (component as string)
          : next.prefix === ""
            ? (component as string)
            : `${next.prefix}/${component as string}`;
      // Charge the allowance before the string is retained: dropping it later
      // would leave the already-built text in `paths` and so bound nothing.
      // A path past the allowance is not stored, which also leaves its
      // descendants without a prefix to extend.
      let retained: string | null = null;
      if (path !== null) {
        if (pathBytes + path.length > MAX_PATH_BYTES) pathBudgetHit += 1;
        else {
          pathBytes += path.length;
          retained = path;
          paths.set(entryIndex, path);
        }
      }
      // An unallocated or undefined-type slot belongs to no tree. Its links are
      // stale fields of a free record: following them would name a live entry
      // under a fabricated hierarchy and drop it from the orphan count.
      if (entry.type === "unknown") continue;
      // Siblings share this entry's parent, so they keep its prefix; only a
      // storage's children take its full path.
      if (entry.leftSibling !== null)
        pending.push({
          index: entry.leftSibling,
          parent: next.parent,
          referringEntry: entryIndex,
          prefix: next.prefix,
          depth: next.depth,
          chainNamed: next.chainNamed,
        });
      if (entry.rightSibling !== null)
        pending.push({
          index: entry.rightSibling,
          parent: next.parent,
          referringEntry: entryIndex,
          prefix: next.prefix,
          depth: next.depth,
          chainNamed: next.chainNamed,
        });
      // Only a canonical storage owns a child tree. An extra root record is a
      // directory entry outside entry 0 that claims to be a root: the format
      // fixes the root at entry 0, so following its child link would present
      // an arbitrary subtree under a name the hierarchy does not grant.
      if (
        (entry.type === "storage" ||
          (entry.type === "root-storage" && entryIndex === rootIndex)) &&
        entry.child !== null
      ) {
        if (next.depth >= MAX_TREE_DEPTH) {
          depthLimited += 1;
          continue;
        }
        pending.push({
          index: entry.child,
          parent: entryIndex,
          referringEntry: entryIndex,
          prefix: retained,
          depth: next.depth + 1,
          chainNamed: descendantsNamed && retained !== null,
        });
      }
    }
  };
  const visitTree = (
    index: number | null,
    parent: number,
    prefix: string | null,
  ): void => {
    if (index === null) return;
    visit(index, parent, prefix);
  };
  const root = raw[rootIndex] as RawEntry;
  visited.add(rootIndex);
  paths.set(rootIndex, "");
  visitTree(root.child, rootIndex, "");

  if (cycleCount !== 0)
    limitations.push(
      `${String(cycleCount)} directory tree link(s) lead back to an entry already listed; those entries keep their first path and the repeating link was not followed`,
    );
  if (depthLimited !== 0)
    limitations.push(
      `${String(depthLimited)} storage(s) nest deeper than ${String(MAX_TREE_DEPTH)} levels; their descendant paths are not resolved`,
    );
  // Only the canonical root and ordinary streams have stream allocation
  // semantics; an ordinary storage's size and start fields are stale, and an
  // extra type-5 record is not the root the format fixes at entry 0.
  const allocationBearing = (entry: RawEntry, index: number): boolean =>
    entry.type === "stream" ||
    (entry.type === "root-storage" && index === rootIndex);
  let orphanCount = 0;
  let brokenChains = 0;
  let overlappingChains = 0;
  let sharedChains = 0;
  let chainBudgetHits = 0;
  // Two entries can name the same starting sector or merge chains, which would
  // publish the same bytes under two identities. The first entry in directory
  // order owns the sectors; a later chain that reaches one of them is left
  // unresolved instead of being read as its own member.
  const ownedSectors = new Map<number, number>();
  let fragmentedChains = 0;
  const entries: CompoundFileDirectoryEntry[] = raw.map((entry, index) => {
    const parent = parents.get(index) ?? null;
    // Undefined nonzero types are retained as metadata. Reachability depends
    // on the tree link, even when the declared type has no defined role.
    if (parent === null && isCompoundFileMember(index, entry.declaredType))
      orphanCount += 1;
    const path = paths.get(index) ?? null;
    const startingSector = isMarker(entry.startingSector)
      ? null
      : entry.startingSector;
    // A stream is empty only when it declares no bytes. A stream that declares
    // bytes but starts at a marker reaches none of them, which is a broken
    // chain rather than an empty stream. Only an allocation-bearing record can
    // be broken this way: an ordinary storage's size and start fields are
    // stale, so counting it would inflate the broken-chain total.
    const bearing = allocationBearing(entry, index);
    const markerStartWithBytes =
      bearing && entry.streamSize > 0 && isMarker(entry.startingSector);
    const empty = entry.streamSize === 0;
    const storage: CompoundFileDirectoryEntry["storage"] = !bearing
      ? null
      : empty
        ? "empty"
        : entry.type === "root-storage"
          ? "fat"
          : !cutoffValid
            ? null
            : entry.streamSize < 4096
              ? "mini"
              : "fat";
    if (markerStartWithBytes) brokenChains += 1;
    if (storage !== "fat" || startingSector === null)
      return {
        index,
        path,
        name: entry.name,
        component: components.get(index) ?? null,
        type: entry.type,
        declaredType: entry.declaredType,
        parentIndex: parent,
        leftSibling: entry.leftSibling,
        rightSibling: entry.rightSibling,
        child: entry.child,
        startingSector,
        streamSize: entry.streamSize,
        streamSizeRepresentable: !entry.streamSizeUnrepresentable,
        storage,
        contiguous: null,
        structuralOverlap: false,
        sharedOverlap: false,
        byteOffset: null,
        chainProblem: markerStartWithBytes ? "marker-start" : null,
      };
    const chain = chains.walk(startingSector);
    const needed = Math.ceil(entry.streamSize / sectorBytes);
    // Cached arrays still cost work when entries share them. Reserve the
    // possible contiguity, structure, sharing and ownership passes up front.
    const inspected =
      !chain.budgetHit && chains.budget.tryCharge(chain.sectors.length * 4);
    // A chain is complete when it did not break and reaches the declared size.
    // Contiguity is a separate fact: a short chain whose reached sectors happen
    // to be consecutive is still incomplete.
    const complete =
      inspected && !chain.broken && chain.sectors.length >= needed;
    const contiguous = inspected
      ? !chain.broken &&
        chain.sectors.every(
          (sector, position) => sector === startingSector + position,
        )
      : null;
    if (!inspected) chainBudgetHits += 1;
    else if (!complete) brokenChains += 1;
    // A complete chain whose sectors are not consecutive has its bytes in the
    // file but no single range to open, so the inventory is not complete for
    // that member even though nothing about the chain is broken.
    else if (!contiguous) fragmentedChains += 1;
    const structuralOverlap = inspected
      ? chain.sectors.some((sector) => structuralSectors.has(sector))
      : null;
    const sharedOverlap = inspected
      ? chain.sectors.some((sector) => {
          const owner = ownedSectors.get(sector);
          return owner !== undefined && owner !== index;
        })
      : null;
    if (structuralOverlap) overlappingChains += 1;
    if (sharedOverlap) sharedChains += 1;
    // Only a chain that becomes the owner of its sectors can be published with
    // a byte range; the chain itself is complete regardless.
    if (inspected && !structuralOverlap && !sharedOverlap)
      for (const sector of chain.sectors)
        if (!ownedSectors.has(sector)) ownedSectors.set(sector, index);
    return {
      index,
      path,
      name: entry.name,
      component: components.get(index) ?? null,
      type: entry.type,
      declaredType: entry.declaredType,
      parentIndex: parent,
      leftSibling: entry.leftSibling,
      rightSibling: entry.rightSibling,
      child: entry.child,
      startingSector,
      streamSize: entry.streamSize,
      streamSizeRepresentable: !entry.streamSizeUnrepresentable,
      storage,
      contiguous,
      structuralOverlap,
      sharedOverlap,
      byteOffset:
        contiguous && complete && !structuralOverlap && !sharedOverlap
          ? sectorOf(startingSector, sectorBytes)
          : null,
      chainProblem: complete ? null : inspected ? "incomplete" : "budget",
    };
  });

  if (orphanCount !== 0)
    limitations.push(
      `${String(orphanCount)} directory entr(ies) are not reachable from the root storage and have no path`,
    );

  if (overlappingChains !== 0)
    limitations.push(
      `${String(overlappingChains)} stream(s) reach sectors the FAT, DIFAT, mini FAT or directory already owns; their byte ranges are left unresolved rather than reading container structure as content`,
    );
  if (sharedChains !== 0)
    limitations.push(
      `${String(sharedChains)} stream(s) reach sectors another stream already owns; their byte ranges are left unresolved rather than reading the same bytes under two identities`,
    );

  if (brokenChains !== 0)
    limitations.push(
      `${String(brokenChains)} stream(s) declare more bytes than their allocation chain reaches; their bytes are incomplete or the chain is broken`,
    );
  // Fragmented is not broken: the bytes are all there, but they are not one
  // range, so the member is listed without a byte range rather than skipped.
  if (fragmentedChains !== 0)
    limitations.push(
      `${String(fragmentedChains)} stream(s) have a complete allocation chain whose sectors are not consecutive; their bytes are in the file but have no contiguous range, so the member is listed without one`,
    );
  if (firstMiniFatSector !== CFB_END_OF_CHAIN && declaredMiniFatSectors === 0)
    limitations.push(
      "header names a mini FAT sector but declares no mini FAT sectors; mini stream contents are not resolved",
    );
  if (pathBudgetHit !== 0)
    limitations.push(
      `directory paths exceeded the ${String(MAX_PATH_BYTES)}-character allowance; ${String(pathBudgetHit)} entr(ies) that would have been named past it keep their declared name and facts but no logical path`,
    );
  if (chainBudgetHits !== 0)
    limitations.push(
      `${String(chainBudgetHits)} stream(s) were left unresolved when the allocation-chain walk and inspection budget (${String(chains.budget.maximum)} sector visits) was exhausted`,
    );

  const metadata: CompoundFileMetadata = {
    kind: "compound-file",
    major_version: majorVersion,
    sector_bytes: sectorBytes,
    mini_sector_bytes: miniSectorBytes,
    fat_sector_count: fatBlocksUsed,
    difat_sector_count: difatSectors.length,
    directory_entry_count: entries.length,
    stream_count: streamCount,
    storage_count: storageCount,
    root_storage_count: rootStorageCount,
    unallocated_entry_count: unallocatedCount,
    orphan_entry_count: orphanCount,
    unreadable_entry_count: unreadableCount,
    broken_chain_count: brokenChains,
    unlisted_fat_sector_count: missingFatSectors + unlistedFatSectors,
  };

  return ok({ metadata, entries, limitations });
};

interface RawEntry {
  readonly name: string | null;
  readonly nameProblem: string | null;
  readonly type: CompoundFileEntryType;
  readonly definedType: boolean;
  /** The type byte exactly as declared, before it is mapped or rejected. */
  readonly declaredType: number;
  readonly leftSibling: number | null;
  readonly rightSibling: number | null;
  readonly child: number | null;
  readonly startingSector: number;
  readonly streamSize: number;
  /**
   * Set when a version-4 entry declares more bytes than a JavaScript number
   * carries exactly; the value is reported as unresolved rather than truncated.
   */
  readonly streamSizeUnrepresentable: boolean;
}

const readEntry = (
  directory: BinaryReader,
  index: number,
  majorVersion: number,
): RawEntry => {
  const base = index * DIRECTORY_ENTRY_BYTES;
  // Fields are read through the caller's reader with per-entry offsets rather
  // than a new reader and buffer view per record: a directory can hold a
  // million entries, and each extra reader is an allocation and a cleanup.
  const { name, problem } = nameOf(directory, base);
  const rawType = directory.bytes[base + ENTRY.objectType]!;
  const type = entryTypeOf(rawType);
  // Version 3 entries only carry the low 32 bits of the stream size; the high
  // 32 bits are reserved and may be stale. Version 4 uses the whole 64-bit
  // field, so masking it there would turn 0x1_00000001 into a one-byte stream.
  const rawSize = directory.word(base + ENTRY.streamSize, 64);
  const declaredSize = majorVersion === 3 ? rawSize & 0xffff_ffffn : rawSize;
  const streamSizeUnrepresentable =
    declaredSize > BigInt(Number.MAX_SAFE_INTEGER);
  const streamSize = streamSizeUnrepresentable
    ? Number.MAX_SAFE_INTEGER
    : Number(declaredSize);
  const linkOf = (offset: number): number | null => {
    const value = directory.u32(base + offset);
    return value === CFB_FREE_SECTOR ? null : value;
  };
  return {
    name,
    nameProblem: problem,
    type: type ?? "unknown",
    definedType: type !== null,
    declaredType: rawType,
    leftSibling: linkOf(ENTRY.leftSibling),
    rightSibling: linkOf(ENTRY.rightSibling),
    child: linkOf(ENTRY.child),
    startingSector: directory.u32(base + ENTRY.startingSector),
    streamSize,
    streamSizeUnrepresentable,
  };
};

/** Streaming form of the same parse: the whole admitted file is buffered once. */
class StreamingCompoundFileDecoder implements RegionDecoder<CompoundFileImage> {
  /**
   * One image buffer of the admitted length, filled as chunks arrive. Retaining
   * the chunks and then copying them into a second equally sized image would
   * need roughly twice the admitted file at the moment of `finish()`, which a
   * container near the 512 MiB ceiling cannot afford.
   */
  #bytes: Uint8Array | undefined;
  #written = 0;

  constructor(readonly fileBytes: number) {}

  write(chunk: Uint8Array): Result<void, RegionDecodeFailure> {
    if (chunk.length > this.fileBytes - this.#written)
      return err(failure("received more bytes than the admitted file length"));
    this.#bytes ??= new Uint8Array(this.fileBytes);
    (this.#bytes as Uint8Array).set(chunk, this.#written);
    this.#written += chunk.length;
    return ok(undefined);
  }

  finish(): Result<CompoundFileImage, RegionDecodeFailure> {
    // `parseCompoundFile` reads the image without copying it, so the buffer
    // holds exactly one copy from the first write through the parse.
    return parseCompoundFile(
      this.#bytes === undefined
        ? new Uint8Array(0)
        : this.#bytes.subarray(0, this.#written),
    );
  }
}

export const createCompoundFileDecoder = (
  fileBytes: number,
): Result<RegionDecoder<CompoundFileImage>, RegionDecodeFailure> =>
  Number.isSafeInteger(fileBytes) &&
  fileBytes >= 0 &&
  fileBytes <= COMPOUND_FILE_MAX_BYTES
    ? ok(new StreamingCompoundFileDecoder(fileBytes))
    : err(
        limit(
          `file is ${String(fileBytes)} bytes, exceeding the fixed ${String(COMPOUND_FILE_MAX_BYTES)}-byte (512 MiB) ceiling`,
          "file-size",
        ),
      );
