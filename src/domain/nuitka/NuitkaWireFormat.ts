export const NUITKA_KAX_MAGIC = Buffer.from("KAX", "latin1");
export const NUITKA_KAY_MAGIC = Buffer.from("KAY", "latin1");
export const NUITKA_ZSTD_FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export type NuitkaNameDialect = "posix" | "windows";

export const NUITKA_NAME_LIMIT = 4096;

export const NUITKA_U32_SIZE = 4;
export const NUITKA_U64_SIZE = 8;

export const NUITKA_FLAG_EXECUTABLE = 0b01;
export const NUITKA_FLAG_SYMLINK = 0b10;
export const NUITKA_POSIX_FLAGS_MASK =
  NUITKA_FLAG_EXECUTABLE | NUITKA_FLAG_SYMLINK;

export const NUITKA_CRC_UNUSABLE_VALUE = 0;

export const nuitkaStoredCrc32 = (computedCrc32: number): number =>
  computedCrc32 >>> 0 || 1;

export const NUITKA_TOC_HEADER_SIZE = NUITKA_U64_SIZE * 2;
export const NUITKA_TOC_MAX_SIZE = 256 * 1024 * 1024;
export const NUITKA_TOC_FLAG_EXECUTABLE = 0b001;
export const NUITKA_TOC_FLAG_SYMLINK = 0b010;
export const NUITKA_TOC_FLAG_LAST = 0b100;
export const NUITKA_TOC_FLAGS_MASK =
  NUITKA_TOC_FLAG_EXECUTABLE | NUITKA_TOC_FLAG_SYMLINK | NUITKA_TOC_FLAG_LAST;

export const NUITKA_CONSTANTS_RESOURCE_TYPE_RCDATA = 10;
export const NUITKA_CONSTANTS_RESOURCE_ID = 3;
export const NUITKA_CONSTANTS_HEADER_SIZE = NUITKA_U32_SIZE * 2;
export const NUITKA_CONSTANTS_ANCHOR = Buffer.from(".bytecode\0", "latin1");
export const NUITKA_CONSTANTS_CHUNK_NAME_LIMIT = 4096;
export const NUITKA_PROTECTION_DIGEST_BYTES = 16;

export const NUITKA_CONSTANTS_VALUE_COUNT_BYTES = 2;
export const NUITKA_CONSTANTS_MIN_PART_SIZE =
  NUITKA_CONSTANTS_VALUE_COUNT_BYTES + 1;

export const NUITKA_BYTECODE_CHUNK_NAME = ".bytecode";
export const NUITKA_FILES_CHUNK_NAME = ".files";
export const NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME = "";
export const NUITKA_GLOBAL_CONSTANTS_LABEL = "__constants";

export const NUITKA_CONST_TAG = {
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
  intPositive: 0x69,
  intNegative: 0x49,
  floatSpecial: 0x5a,
  float: 0x66,
  textEmpty: 0x73,
  textSingle: 0x77,
  textUtf8LengthPrefixed: 0x76,
  textUtf8ZeroTerminated: 0x75,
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
  end: 0x2e,
} as const;

export const NUITKA_CONST_FLOAT_SPECIAL = {
  positiveZero: 0x00,
  negativeZero: 0x01,
  positiveNan: 0x02,
  negativeNan: 0x03,
  positiveInfinity: 0x04,
  negativeInfinity: 0x05,
} as const;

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
