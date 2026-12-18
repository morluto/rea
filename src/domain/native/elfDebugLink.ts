import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { requirePresence } from "../schemaConstraints.js";
import { ELF_OBJECT_TYPE_NAMES } from "./elfNotes.js";
import { coverageStatusSchema } from "../coverage.js";
import {
  DEFAULT_ELF_READ_FILE_BYTES,
  MINIMUM_ELF_READ_FILE_BYTES,
  type ElfReadBudgets,
} from "./elfReadBudgets.js";
import { maxStructureBytesSchema } from "./nativeStructureBudget.js";

const uint = z.number().int().min(0).max(0xffffffff);
const crc32Hex = z.string().regex(/^[0-9a-f]{8}$/u);
const buildIdHex = z.string().regex(/^(?:[0-9a-f]{2}){1,256}$/u);

export const MAX_INSPECT_ELF_DEBUG_LINK_FILE_BYTES = 536870912;
export const MAX_INSPECT_ELF_DEBUG_LINK_ENTRIES = 256;
export const DEFAULT_INSPECT_ELF_DEBUG_LINK_ENTRIES = 128;

export const ELF_DEBUG_LINK_READ_BUDGETS: ElfReadBudgets = {
  max_file_bytes: {
    unit: "bytes",
    minimum: MINIMUM_ELF_READ_FILE_BYTES,
    maximum: MAX_INSPECT_ELF_DEBUG_LINK_FILE_BYTES,
    default_value: DEFAULT_ELF_READ_FILE_BYTES,
  },
  max_entries: {
    unit: "count",
    minimum: 1,
    maximum: MAX_INSPECT_ELF_DEBUG_LINK_ENTRIES,
    default_value: DEFAULT_INSPECT_ELF_DEBUG_LINK_ENTRIES,
  },
};
export const MAX_ELF_DEBUG_LINK_NAME_BYTES = 4096;
export const MAX_ELF_DEBUG_ALT_BUILD_ID_BYTES = 256;
export const GNU_DEBUG_DIRECTORY = "/usr/lib/debug";

export const ELF_DEBUG_LINK_LIMITATIONS = [
  "This workflow does not execute the image, search the filesystem for debug files, or use the network.",
  "Lookup paths are conventional GNU/Linux strings. They are not opened.",
  "The listed lookup paths are the build-id path, <directory>/.debug/<name>, and /usr/lib/debug/<directory>/<name>. A same-directory <directory>/<name> string is not included.",
  "Target-derived file names and lookup paths are untrusted data.",
  "The .gnu_debugdata xz payload is not decoded. Presence, file offset, and stored size are reported.",
  "A missing named section is observed absence only when section names are complete.",
  "GNU build-id absence means the declared note tables had no build-id. It is not proof the image never carried one.",
  "Candidate verification compares this image's debuglink CRC32 and GNU build-id with one caller-selected file. The .gnu_debugaltlink build-id is not that comparison.",
  "Debuglink and debugaltlink names use a byte-preserving Latin1 projection. Their original text encoding is unobserved.",
] as const;

export const ELF_DEBUG_LINK_UNAVAILABLE_CHECK_LIMITATION =
  "An unavailable CRC32 or build-id check is not a match.";

export const ELF_DEBUG_LINK_CANNOT_VERIFY_LIMITATION =
  "Neither the debuglink CRC32 nor the GNU build-id could be compared with the candidate.";

export const ELF_DEBUG_LINK_CANDIDATE_PREFIX_LIMITATION =
  "The candidate is larger than max_file_bytes. Its CRC32 and SHA-256 cover the whole file, but its sections and GNU build-id were not decoded.";

export const ELF_DEBUG_LINK_CANDIDATE_BUDGET_LIMITATION =
  "The candidate exceeded the max_entries or ELF decoding budget. Its CRC32 and SHA-256 cover the whole file, but candidate facts that were not decoded are unknown.";

export const ELF_DEBUG_LINK_CANDIDATE_UNREADABLE_LIMITATION =
  "The selected candidate could not be read as one unchanged regular file, so it was not compared.";

export const ELF_DEBUG_LINK_CANDIDATE_INCOMPLETE_LIMITATION =
  "The candidate read did not complete, so the candidate was not compared. Only the image linkage is retained.";

export const ELF_DEBUG_LINK_CANDIDATE_COMPARISON_INCOMPLETE_LIMITATION =
  "The candidate read completed. Its ELF comparison did not complete.";

export const DEFAULT_ELF_DEBUG_CANDIDATE_BYTES = 0xffffffff;

const ELF_DEBUG_LINK_CANDIDATE_BUDGET: ParameterBudget = {
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
  default_value: DEFAULT_ELF_DEBUG_CANDIDATE_BYTES,
  unit: "bytes",
};

export const elfDebugCandidateBudgetLimit = (
  effectiveValue: number,
  requiredValue?: number,
): AnalysisParameterLimit => ({
  ...parameterBudgetLimit(
    "max_candidate_bytes",
    ELF_DEBUG_LINK_CANDIDATE_BUDGET,
    effectiveValue,
  ),
  ...(requiredValue === undefined ? {} : { required_value: requiredValue }),
});

export const ELF_DEBUG_LINK_MULTIPLE_BUILD_IDS_LIMITATION =
  "Multiple distinct GNU build-ids were observed. None is selected as the image build-id.";

export const ELF_DEBUG_LINK_LIMITATION_CODES = [
  "standing_caveats",
  "name_not_single_segment",
  "multiple_build_ids",
  "candidate_prefix_only",
  "candidate_budget_exceeded",
  "candidate_unreadable",
  "candidate_read_incomplete",
  "candidate_comparison_incomplete",
  "unavailable_check",
  "cannot_verify",
] as const;

export const elfDebugLinkLimitationCodeSchema = z.enum(
  ELF_DEBUG_LINK_LIMITATION_CODES,
);
export type ElfDebugLinkLimitationCode = z.infer<
  typeof elfDebugLinkLimitationCodeSchema
>;

export const ELF_DEBUG_LINK_NAME_SEGMENT_LIMITATION =
  "The debuglink file name is not a single path segment, so directory lookup paths were not derived.";

const sectionStatus = z.enum([
  "present",
  "absent",
  "unknown",
  "malformed",
  "unsupported",
]);

const range = z.strictObject({ offset: uint, bytes: uint });

const untrustedName = z.strictObject({
  text: z.string().min(1).max(MAX_ELF_DEBUG_LINK_NAME_BYTES),
  encoding: z.literal("latin1"),
  trust: z.literal("observed-untrusted"),
});

const DEBUGLINK_REASONS = [
  "debuglink_not_file_backed",
  "debuglink_section_compressed",
  "debuglink_unterminated_name",
  "debuglink_empty_name",
  "debuglink_truncated",
  "debuglink_duplicate_section",
  "debuglink_name_exceeds_limit",
] as const;

const ALT_REASONS = [
  "debugaltlink_not_file_backed",
  "debugaltlink_section_compressed",
  "debugaltlink_unterminated_name",
  "debugaltlink_empty_name",
  "debugaltlink_missing_build_id",
  "debugaltlink_duplicate_section",
  "debugaltlink_name_exceeds_limit",
  "debugaltlink_build_id_exceeds_limit",
] as const;

const DEBUGDATA_REASONS = [
  "debugdata_not_file_backed",
  "debugdata_section_compressed",
  "debugdata_truncated",
  "debugdata_not_xz",
  "debugdata_duplicate_section",
] as const;

const BUILD_ID_REASONS = [
  "note_tables_malformed",
  "note_tables_unsupported",
  "multiple_build_ids",
  "build_id_exceeds_limit",
] as const;

const LOOKUP_KINDS = [
  "build_id",
  "debug_subdirectory",
  "global_debug_directory",
  "alt_build_id",
] as const;

const CANDIDATE_SECTION_STATUSES = [
  "present",
  "absent",
  "unknown",
  "not_elf",
] as const;

const CHECK_STATUSES = ["match", "mismatch", "unavailable"] as const;

const BUILD_ID_CHECK_REASONS = [
  "binary_build_id_absent",
  "binary_build_id_unknown",
  "binary_build_id_conflict",
  "candidate_not_elf",
  "candidate_build_id_absent",
  "candidate_build_id_unknown",
  "candidate_build_id_conflict",
  "candidate_elf_malformed",
  "candidate_unreadable",
] as const;

const VERIFICATION_REASONS = [
  "crc32_mismatch",
  "build_id_mismatch",
  "crc32_and_build_id_mismatch",
  "no_comparable_identity",
  "candidate_unreadable",
] as const;

export const inspectElfDebugLinkInputSchema = requirePresence(
  z.strictObject({
    path: absoluteLocalPathStringSchema.describe(
      "Absolute filesystem path to an ELF32/ELF64 image",
    ),
    candidate_path: absoluteLocalPathStringSchema
      .optional()
      .describe(
        "Optional absolute path of one caller-selected file to verify against the debuglink CRC32 and GNU build-id",
      ),
    max_candidate_bytes: z
      .number()
      .int()
      .min(ELF_DEBUG_LINK_CANDIDATE_BUDGET.minimum)
      .max(ELF_DEBUG_LINK_CANDIDATE_BUDGET.maximum)
      .optional()
      .describe(
        "Maximum bytes to stream and hash from candidate_path (default 4 GiB minus 1 byte); requires candidate_path",
      ),
    max_structure_bytes: maxStructureBytesSchema,
    max_file_bytes: parameterBudgetSchema(
      ELF_DEBUG_LINK_READ_BUDGETS.max_file_bytes,
    ).describe("Maximum stable artifact bytes to read (default 64 MiB)"),
    max_entries: parameterBudgetSchema(
      ELF_DEBUG_LINK_READ_BUDGETS.max_entries,
    ).describe(
      "Maximum note entries to examine while reading GNU build-ids; an image exceeding the budget fails without partial success, and a candidate exceeding it leaves its build-id check unavailable",
    ),
  }),
  [
    {
      when: "max_candidate_bytes",
      requires: "candidate_path",
      message: "max_candidate_bytes bounds the streamed candidate_path file.",
    },
  ],
);

const debuglinkSchema = z.strictObject({
  status: sectionStatus,
  location: range.nullable(),
  filename: untrustedName.nullable(),
  crc32_hex: crc32Hex.nullable(),
  reason: z.enum(DEBUGLINK_REASONS).nullable(),
});

const debugaltlinkSchema = z.strictObject({
  status: sectionStatus,
  location: range.nullable(),
  filename: untrustedName.nullable(),
  build_id_hex: buildIdHex.nullable(),
  reason: z.enum(ALT_REASONS).nullable(),
});

const debugdataSchema = z.strictObject({
  status: sectionStatus,
  location: range.nullable(),
  xz_magic: z.boolean().nullable(),
  reason: z.enum(DEBUGDATA_REASONS).nullable(),
});

const buildIdSourceSchema = z.strictObject({
  hex: buildIdHex,
  table_kind: z.enum(["program", "section"]),
  table_index: uint,
  note: range,
  descriptor: range,
});

const buildIdSchema = z.strictObject({
  status: z.enum(["observed", "absent", "unknown", "conflict"]),
  hex: buildIdHex.nullable(),
  ids: z.array(buildIdHex),
  sources: z.array(buildIdSourceSchema),
  reason: z.enum(BUILD_ID_REASONS).nullable(),
});

const lookupPathSchema = z.strictObject({
  kind: z.enum(LOOKUP_KINDS),
  path: z.string().min(1),
  trust: z.literal("observed-untrusted"),
});

const candidateSchema = z.strictObject({
  path: z.string().min(1),
  sha256: digestSchema,
  bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  format: z.enum(["elf32", "elf64"]).nullable(),
  byte_order: z.enum(["little", "big"]).nullable(),
  debug_info: z.enum(CANDIDATE_SECTION_STATUSES),
  symtab: z.enum(CANDIDATE_SECTION_STATUSES),
});

const crc32CheckSchema = z.strictObject({
  status: z.enum(CHECK_STATUSES),
  expected_hex: crc32Hex.nullable(),
  observed_hex: crc32Hex.nullable(),
  reason: z.enum(["debuglink_crc_absent", "candidate_unreadable"]).nullable(),
});

const buildIdCheckSchema = z.strictObject({
  status: z.enum(CHECK_STATUSES),
  binary_hex: buildIdHex.nullable(),
  candidate_hex: buildIdHex.nullable(),
  reason: z.enum(BUILD_ID_CHECK_REASONS).nullable(),
});

const verificationSchema = z.strictObject({
  status: z.enum(["matches", "does_not_match", "cannot_verify"]),
  reason: z.enum(VERIFICATION_REASONS).nullable(),
  crc32: crc32CheckSchema,
  build_id: buildIdCheckSchema,
});

export const elfDebugLinkSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  format: z.enum(["elf32", "elf64"]),
  byte_order: z.enum(["little", "big"]),
  machine: uint,
  type: uint,
  type_name: z.enum(ELF_OBJECT_TYPE_NAMES),
  debuglink: debuglinkSchema,
  debugaltlink: debugaltlinkSchema,
  debugdata: debugdataSchema,
  build_id: buildIdSchema,
  lookup_paths: z.array(lookupPathSchema),
  candidate: candidateSchema.nullable(),
  verification: verificationSchema.nullable(),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    examined_sections: uint,
  }),
  limitation_codes: z.array(elfDebugLinkLimitationCodeSchema),
  limitations: z.array(z.string()),
});

export type ElfDebugLink = z.infer<typeof elfDebugLinkSchema>;
export type InspectElfDebugLinkInput = z.infer<
  typeof inspectElfDebugLinkInputSchema
>;
export type ElfDebugFileLookupPath = ElfDebugLink["lookup_paths"][number];

export const debugFileNameIsSingleSegment = (name: string): boolean =>
  name !== "." && name !== ".." && /^[^/\\]+$/u.test(name);

const buildIdDirectoryPath = (hex: string | null): string | null => {
  if (hex === null || !/^(?:[0-9a-f]{2})+$/u.test(hex)) return null;
  return `${GNU_DEBUG_DIRECTORY}/.build-id/${hex.slice(0, 2)}/${hex.slice(2)}.debug`;
};

const imageDirectory = (
  binaryPath: string,
): {
  readonly directory: string;
  readonly separator: "/" | "\\";
  readonly globalRelative: string;
} => {
  const drive = /^([A-Za-z]):[\\/]/u.exec(binaryPath);
  const windows = drive !== null || binaryPath.startsWith("\\");
  const slash = windows
    ? Math.max(binaryPath.lastIndexOf("/"), binaryPath.lastIndexOf("\\"))
    : binaryPath.lastIndexOf("/");
  const directory = slash <= 0 ? "" : binaryPath.slice(0, slash);
  if (!windows)
    return { directory, separator: "/", globalRelative: directory.slice(1) };
  const letter = drive?.[1];
  const rest = letter === undefined ? directory : directory.slice(2);
  const segments = rest.split(/[\\/]+/u).filter((part) => part.length > 0);
  return {
    directory,
    separator: binaryPath.includes("\\") ? "\\" : "/",
    globalRelative: [
      ...(letter === undefined ? [] : [letter]),
      ...segments,
    ].join("/"),
  };
};

export const deriveDebugFileLookupPaths = (input: {
  readonly binaryPath: string;
  readonly debuglinkName: string | null;
  readonly buildIdHex: string | null;
  readonly altBuildIdHex: string | null;
}): ElfDebugFileLookupPath[] => {
  const paths: ElfDebugFileLookupPath[] = [];
  const buildId = buildIdDirectoryPath(input.buildIdHex);
  if (buildId !== null)
    paths.push({
      kind: "build_id",
      path: buildId,
      trust: "observed-untrusted",
    });
  if (
    input.debuglinkName !== null &&
    debugFileNameIsSingleSegment(input.debuglinkName)
  ) {
    const { directory, separator, globalRelative } = imageDirectory(
      input.binaryPath,
    );
    const name = input.debuglinkName;
    paths.push({
      kind: "debug_subdirectory",
      path: `${directory}${separator}.debug${separator}${name}`,
      trust: "observed-untrusted",
    });
    paths.push({
      kind: "global_debug_directory",
      path:
        globalRelative.length === 0
          ? `${GNU_DEBUG_DIRECTORY}/${name}`
          : `${GNU_DEBUG_DIRECTORY}/${globalRelative}/${name}`,
      trust: "observed-untrusted",
    });
  }
  const alt = buildIdDirectoryPath(input.altBuildIdHex);
  if (alt !== null)
    paths.push({
      kind: "alt_build_id",
      path: alt,
      trust: "observed-untrusted",
    });
  return paths;
};
