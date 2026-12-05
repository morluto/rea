/**
 * Fixed wire-format constants for Nuitka KAX/KAY onefile payloads and the
 * TOC layout, owned by the domain layer.
 * Values are facts observed in Nuitka 4.3.5 products and the
 * upstream OnefileBootstrap.c source; the revision table records which
 * layout applies to which upstream version range.
 */

export const NUITKA_KAX_MAGIC = Buffer.from("KAX", "latin1");
export const NUITKA_KAY_MAGIC = Buffer.from("KAY", "latin1");
/** Zstd frame magic `28 b5 2f fd` distinguishing KAY global vs per-file. */
export const NUITKA_ZSTD_FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export type NuitkaNameDialect = "posix" | "windows";

/** Fixed format limit: member names are at most 4096 characters. */
export const NUITKA_NAME_LIMIT = 4096;

export const NUITKA_U32_SIZE = 4;
export const NUITKA_U64_SIZE = 8;

export const NUITKA_FLAG_EXECUTABLE = 0b01;
export const NUITKA_FLAG_SYMLINK = 0b10;
/** POSIX stream flags accept only bits 0/1; other bits are format errors. */
export const NUITKA_POSIX_FLAGS_MASK =
  NUITKA_FLAG_EXECUTABLE | NUITKA_FLAG_SYMLINK;

/**
 * CRC semantics: the field exists only in caching builds and
 * the producer writes `crc32 or 1`, so an observed 0 never means an
 * expected CRC of 0 — it means the checksum value is unusable.
 */
export const NUITKA_CRC_UNUSABLE_VALUE = 0;

/** The CRC32 value a caching build stores for `content`: the producer
 * writes `crc32 or 1`, so an empty file's computed zero is stored as 1.
 * Every reader compares the stored field with this value, never with the
 * raw zero a producer never stores. */
export const nuitkaStoredCrc32 = (computedCrc32: number): number =>
  computedCrc32 >>> 0 || 1;

/**
 * TOC layout (upstream develop source): 16-byte header, 12/16-byte entry
 * variants, `toc_size` capped at 256 MiB, LAST flag on the final entry.
 */
export const NUITKA_TOC_HEADER_SIZE = NUITKA_U64_SIZE * 2;
export const NUITKA_TOC_MAX_SIZE = 256 * 1024 * 1024;
export const NUITKA_TOC_FLAG_EXECUTABLE = 0b001;
export const NUITKA_TOC_FLAG_SYMLINK = 0b010;
export const NUITKA_TOC_FLAG_LAST = 0b100;
export const NUITKA_TOC_FLAGS_MASK =
  NUITKA_TOC_FLAG_EXECUTABLE | NUITKA_TOC_FLAG_SYMLINK | NUITKA_TOC_FLAG_LAST;

// ---- Constants blob: the legacy
// `RT_RCDATA/3` `[u32 crc32][u32 size]` header exists only in ≤4.0.8
// Windows builds; 4.1.3+ carries a headerless incbin chunk stream whose
// first record name doubles as the `.bytecode\0` anchor. ----
export const NUITKA_CONSTANTS_RESOURCE_TYPE_RCDATA = 10;
export const NUITKA_CONSTANTS_RESOURCE_ID = 3;
/** `[u32 crc32][u32 size]` legacy header (never the current layout). */
export const NUITKA_CONSTANTS_HEADER_SIZE = NUITKA_U32_SIZE * 2;
export const NUITKA_CONSTANTS_ANCHOR = Buffer.from(".bytecode\0", "latin1");
export const NUITKA_CONSTANTS_CHUNK_NAME_LIMIT = 4096;
/** Synthetic/observed commercial data-hiding digest marker width (0.5). */
export const NUITKA_PROTECTION_DIGEST_BYTES = 16;

/**
 * Every chunk part is `[u16 value count][values][end tag]`
 * (`DataComposer._writeConstantStream`): no u32 count exists in a part, the
 * count is a number of values rather than of code objects, and the smallest
 * legal part is an empty chunk (count plus end tag). The end tag value is
 * `NUITKA_CONST_TAG.end`.
 */
export const NUITKA_CONSTANTS_VALUE_COUNT_BYTES = 2;
export const NUITKA_CONSTANTS_MIN_PART_SIZE =
  NUITKA_CONSTANTS_VALUE_COUNT_BYTES + 1;

// Chunk records are `[UTF-8 name NUL][u32 size][part]` with no terminator.
// Nuitka writes `.const` files in sorted filename order and derives chunk
// names from them (`DataComposerInterface.deriveModuleConstantsBlobName`):
// `.bytecode` sorts first, `__constants` is stored under an empty name,
// and every module chunk carries its module name. A blob carries no module
// table, so no chunk name is reserved: a module is a named chunk whatever
// the name.
export const NUITKA_BYTECODE_CHUNK_NAME = ".bytecode";
export const NUITKA_FILES_CHUNK_NAME = ".files";
export const NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME = "";
/** Display reference for constants of the empty-named `__constants` chunk. */
export const NUITKA_GLOBAL_CONSTANTS_LABEL = "__constants";

/**
 * Constant value tags of Nuitka 4.3.5
 * (`nuitka/build/include/nuitka/constants_blob_spec.h`, read at tag 4.3.5).
 * Every value opens with one of these ASCII bytes; the operand that follows
 * is fixed by the tag: ULEB128 counts and magnitudes, NUL-terminated or
 * length-prefixed strings, one-byte indexes, 8-byte little-endian doubles.
 * The table is upstream's; the reader below follows
 * `HelpersConstantsBlob.c` and the writer `DataComposer._writeConstantValue`.
 */
export const NUITKA_CONST_TAG = {
  /** Repeats the value in the slot before it, inside one sequence. */
  previous: 0x70,
  none: 0x6e,
  true: 0x74,
  false: 0x46,
  tuple: 0x54,
  list: 0x4c,
  dict: 0x44,
  set: 0x53,
  frozenset: 0x50,
  frozendict: 0x65,
  longPositiveSmall: 0x6c,
  longNegativeSmall: 0x71,
  longPositiveLarge: 0x67,
  longNegativeLarge: 0x47,
  /** Python 2 builds only; a Python 3 blob never stores them. */
  intPositive: 0x69,
  intNegative: 0x49,
  floatSpecial: 0x5a,
  float: 0x66,
  textEmpty: 0x73,
  textSingle: 0x77,
  textUtf8LengthPrefixed: 0x76,
  textUtf8ZeroTerminated: 0x75,
  /** An interned identifier: NUL-terminated UTF-8, as the text tag above. */
  attributeName: 0x61,
  bytesLengthPrefixed: 0x62,
  bytesZeroTerminated: 0x63,
  bytesSingle: 0x64,
  slice: 0x3a,
  range: 0x3b,
  complexSpecial: 0x4a,
  complex: 0x6a,
  bytearray: 0x42,
  builtinAnon: 0x4d,
  builtinSpecial: 0x51,
  blobData: 0x58,
  genericAlias: 0x41,
  unionType: 0x48,
  builtinNamed: 0x4f,
  builtinException: 0x45,
  codeObject: 0x43,
  moduleCodeObject: 0x4b,
  classCodeObject: 0x57,
  generatorExpressionCodeObject: 0x59,
  /** Closes the value list of a chunk part; never a value. */
  end: 0x2e,
} as const;

/** The one-byte operand of the special float tag
 * (`NUITKA_CONSTANT_BLOB_FLOAT_SPECIAL_*`). The stream stores no bits for
 * these values, only which special value it is. */
export const NUITKA_CONST_FLOAT_SPECIAL = {
  positiveZero: 0x00,
  negativeZero: 0x01,
  positiveNan: 0x02,
  negativeNan: 0x03,
  positiveInfinity: 0x04,
  negativeInfinity: 0x05,
} as const;

/** Code object flags (`NUITKA_CONSTANT_BLOB_CODE_FLAG_*`); the two kind bits
 * are one field selected by `NUITKA_CONST_CODE_KIND_MASK`. */
export const NUITKA_CONST_CODE_FLAG = {
  qualname: 0x000001,
  freeVars: 0x000002,
  kwOnly: 0x000004,
  posOnly: 0x000008,
  optimized: 0x000040,
  newlocals: 0x000080,
  varargs: 0x000100,
  varkeywords: 0x000200,
  futureDivision: 0x000400,
  futureUnicodeLiterals: 0x000800,
  futurePrintFunction: 0x001000,
  futureAbsoluteImport: 0x002000,
  futureGeneratorStop: 0x004000,
  futureAnnotations: 0x008000,
  futureBarryAsBdfl: 0x010000,
  nofree: 0x020000,
} as const;
export const NUITKA_CONST_CODE_KIND = {
  generator: 0x10,
  coroutine: 0x20,
  asyncgen: 0x30,
} as const;
export const NUITKA_CONST_CODE_KIND_MASK = 0x30;

/**
 * Version boundary table, from source and product evidence through
 * 2026-11-23. It annotates features with the upstream version ranges where
 * they were verified; field sets are decided by structural facts (carrier
 * dialect, caching parameter, resource directory contents, magic), never by
 * the version number. Out-of-scope shapes are recorded as explicit
 * `unsupported` entries instead of being silently excluded.
 */
export type NuitkaVersionFeature =
  | "kax-kay-stream"
  | "per-member-crc"
  | "pe-rcdata-resources"
  | "constants-blob-crc-header"
  | "toc-layout"
  | "unknown";

export interface NuitkaVersionBoundary {
  readonly id: string;
  readonly feature: NuitkaVersionFeature;
  readonly nuitkaVersions: string;
  readonly support: "supported" | "unsupported";
  readonly evidence: string;
  readonly notes: string;
}

export const NUITKA_VERSION_BOUNDARIES: readonly NuitkaVersionBoundary[] = [
  {
    id: "kax-kay-stream-1",
    feature: "kax-kay-stream",
    nuitkaVersions: "1.9.7 – 4.3.5",
    support: "supported",
    evidence:
      "upstream source 1.9.7/2.4.11/2.7.5/4.0.8/4.3.5; real 4.3.5 products on macOS/Linux/Windows",
    notes:
      "field sets follow the carrier dialect and {CACHE_DIR}, never the version number; POSIX narrow-byte names + u8 flags, Windows UTF-16LE without flags; KAY global or per-file zstd; archive per-file (u32 archive_size + independent frames) stable since 1.9.7",
  },
  {
    id: "per-member-crc-caching",
    feature: "per-member-crc",
    nuitkaVersions: "1.9.7 – 4.3.5 (caching builds only)",
    support: "supported",
    evidence:
      "source writes `crc32 or 1` since 1.9.7; real caching products 4.0.8 4/4 and 4.3.5 6/6 CRC matches",
    notes:
      "CRC field presence follows the caching build parameter, never the version number; a stored 0 means the checksum value is unusable, not an expected 0",
  },
  {
    id: "pe-rcdata-27-3",
    feature: "pe-rcdata-resources",
    nuitkaVersions: "≤ 4.0.8 Windows builds",
    support: "supported",
    evidence:
      "source MAKEINTRESOURCE(27)/(3) through 4.0.8, gone from 4.1.3; real 4.0.8 x64/x86 products; 4.3.5 has no type 10",
    notes:
      "ID 27 carries the onefile payload (closed carrier, u64 payload-length trailer), ID 3 the module constants blob; admission reads the actual resource directory, never the version number; 4.1+ locates blobs via incbin/named sections",
  },
  {
    id: "constants-crc-header-27-3",
    feature: "constants-blob-crc-header",
    nuitkaVersions: "≤ 4.0.8 Windows builds",
    support: "supported",
    evidence:
      "HelpersConstantsBlob.c carries CRC verification through 4.0.8 and none from 4.1.3; real 4.0.8 products carry the [u32 crc32][u32 size] header on resource 3",
    notes:
      'the outer [u32 crc32][u32 size] header is never the current layout; 4.1+ must report crc_status="absent"',
  },
  {
    id: "toc-develop-4.4rc12",
    feature: "toc-layout",
    nuitkaVersions: "develop 4.4rc12 (commit e241721a) only",
    support: "supported",
    evidence: "no stable release 1.9.7–4.3.5 emits a TOC",
    notes:
      "only this commit's 12/16-byte entry variants are recognized; the KAYKAY! debug head and trailing length stay outside support",
  },
  {
    id: "toc-stable-release",
    feature: "toc-layout",
    nuitkaVersions:
      "stable releases with a TOC (none published as of 2026-11-23)",
    support: "unsupported",
    evidence: "unverified: no stable release with a TOC exists yet",
    notes:
      "explicitly unsupported until a stable release ships a TOC; extend this table then instead of reusing the develop rules",
  },
  {
    id: "unknown-revision",
    feature: "unknown",
    nuitkaVersions: "any version outside the recorded boundaries",
    support: "unsupported",
    evidence: "no verified evidence for other revisions",
    notes:
      "unknown revisions are explicitly unsupported; field sets are never guessed from the version number",
  },
];
