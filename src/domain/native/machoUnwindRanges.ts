import { z } from "zod";

import { COMPACT_UNWIND_MODES } from "../apple/compactUnwindEncoding.js";
import {
  machoSliceArchitectureSchema,
  machoTargetSelectionSchema,
} from "../apple/machoTargetSelection.js";
import { BINARY_ARCHITECTURES } from "../binaryTargetTypes.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { maxStructureBytesSchema } from "./nativeStructureBudget.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

const uint = z.number().int().min(0).max(0xffffffff);
const hexValue = z.string().regex(/^0x[0-9a-f]+$/u);

export const MACHO_UNWIND_FILE_CEILING_BYTES = 0xffffffff;
export const MAX_INSPECT_MACHO_UNWIND_FILE_BYTES = 536870912;
export const MAX_INSPECT_MACHO_UNWIND_PAGE = 4096;

export const MACHO_UNWIND_LIMITATIONS = {
  derived:
    "Function lengths are derived: each range ends at the next entry of its page, or at the next first-level offset for the page's last entry. The table stores no lengths.",
  coverage:
    "The linker merges neighbouring functions that unwind the same way into one entry, and code without unwind information can fall inside a preceding range or outside every range, so a range is not proof of one function and a missing entry is not proof of none.",
  operands:
    "Saved registers and stack sizes in an encoding are not decoded, __eh_frame and LSDA contents are not read, and personality pointers are not dereferenced.",
  absent: "The image declares no __TEXT,__unwind_info section.",
  architecture:
    "Compact unwind encodings are decoded only for x86_64 and arm64; this image's table was not decoded.",
  noFileBytes:
    "The image declares __TEXT,__unwind_info but keeps no file bytes for its segment, as a dSYM companion file does.",
  duplicateSections:
    "__TEXT,__unwind_info is declared more than once; the first section was decoded.",
  missingText:
    "The image has no __TEXT segment, so image offsets have no VM address.",
  textNotAtHeader:
    "The mach_header is not mapped at the __TEXT vmaddr. Addresses are anchored on that vmaddr; the unwinder adds offsets to the mach_header address, which differs here or is unknown.",
} as const;

export const MACHO_UNWIND_ENTRY_BUDGET = {
  minimum: 1,
  maximum: 16_777_216,
  default_value: 2_097_152,
  unit: "count",
} as const satisfies ParameterBudget;

export const machoUnwindEntryLimit = (
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    "max_entries",
    MACHO_UNWIND_ENTRY_BUDGET,
    effectiveValue,
  );

const selectionKindSchema = z.enum([
  "functions",
  "dwarf",
  "lsda",
  "issues",
  "pages",
]);

export const inspectMachoUnwindRangesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a thin or universal Mach-O image",
  ),
  architecture: machoSliceArchitectureSchema.optional(),
  max_file_bytes: z
    .number()
    .int()
    .min(64)
    .max(MAX_INSPECT_MACHO_UNWIND_FILE_BYTES)
    .default(67108864)
    .describe(
      "Maximum bytes this reader reads from the artifact: headers, load commands and the __unwind_info section (default 64 MiB). The file may be larger; its one hashing pass is not counted",
    ),
  max_structure_bytes: maxStructureBytesSchema,
  max_entries: parameterBudgetSchema(MACHO_UNWIND_ENTRY_BUDGET).describe(
    "Maximum function, first-level index and LSDA entries to decode in total (default 2097152); a larger table fails without partial success",
  ),
  kind: selectionKindSchema
    .default("functions")
    .describe(
      "Return every function entry, only DWARF-mode entries, only entries with an LSDA, only entries with issues, or the first-level index pages with the common encodings; counts always cover every entry",
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .max(0xffffffff)
    .default(0)
    .describe("Zero-based index into the selected entries"),
  limit: z
    .number()
    .int()
    .min(0)
    .max(MAX_INSPECT_MACHO_UNWIND_PAGE)
    .default(64)
    .describe("Maximum entries to return in this page; 0 returns counts only"),
});
export type InspectMachoUnwindRangesInput = z.infer<
  typeof inspectMachoUnwindRangesInputSchema
>;

export const MACHO_UNWIND_FUNCTION_ISSUES = [
  "unsorted",
  "empty_range",
  "end_before_start",
  "outside_page",
  "out_of_text",
  "encoding_unresolved",
  "mode_unknown",
  "personality_unresolved",
  "lsda_missing",
  "lsda_unflagged",
  "fde_outside_eh_frame",
] as const;

export const MACHO_UNWIND_PAGE_ISSUES = [
  "out_of_order",
  "missing_page",
  "unknown_kind",
  "overlaps",
  "arrays_overlap",
  "sentinel_has_page",
] as const;

export const machoUnwindFunctionSchema = z.strictObject({
  index: uint,
  page_index: uint,
  function_offset: hexValue,
  address: hexValue.nullable(),
  derived_length: uint.nullable(),
  encoding: hexValue.nullable(),
  mode: z.enum(COMPACT_UNWIND_MODES).nullable(),
  function_start: z.boolean().nullable(),
  personality: z
    .strictObject({
      index: z.number().int().min(1).max(3),
      pointer_offset: hexValue.nullable(),
    })
    .nullable(),
  has_lsda: z.boolean().nullable(),
  lsda_offset: hexValue.nullable(),
  dwarf_fde_offset: hexValue.nullable(),
  issues: z.array(z.enum(MACHO_UNWIND_FUNCTION_ISSUES)),
});
export type MachoUnwindFunction = z.infer<typeof machoUnwindFunctionSchema>;

export const machoUnwindPageSchema = z.strictObject({
  index: uint,
  kind: z.enum(["regular", "compressed", "unknown", "missing", "sentinel"]),
  raw_kind: uint.nullable(),
  function_offset: hexValue,
  second_level_section_offset: uint,
  lsda_section_offset: uint,
  first_function_index: uint.nullable(),
  function_count: uint,
  page_encoding_count: uint,
  lsda_count: uint,
  issues: z.array(z.enum(MACHO_UNWIND_PAGE_ISSUES)),
});
export type MachoUnwindPage = z.infer<typeof machoUnwindPageSchema>;

const arraySchema = z.strictObject({ section_offset: uint, count: uint });

export const machoUnwindRangesSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  format: z.literal("macho"),
  architecture: z.enum(BINARY_ARCHITECTURES).nullable(),
  bits: z.union([z.literal(32), z.literal(64)]),
  byte_order: z.enum(["little", "big"]),
  selected_slice: machoTargetSelectionSchema.optional(),
  image_base: hexValue.nullable(),
  unwind_info: z.strictObject({
    status: z.enum([
      "present",
      "absent",
      "no_file_bytes",
      "unsupported_architecture",
    ]),
    address: hexValue.nullable(),
    size: uint.nullable(),
    file_offset: uint.nullable(),
    version: uint.nullable(),
    common_encodings: arraySchema
      .extend({ values: z.array(hexValue).nullable() })
      .nullable(),
    personalities: arraySchema
      .extend({ pointer_offsets: z.array(hexValue) })
      .nullable(),
    index: arraySchema.nullable(),
  }),
  eh_frame: z.strictObject({ address: hexValue, size: uint }).nullable(),
  coverage: z.strictObject({
    status: knownCoverageStatusSchema,
    total_functions: uint,
    function_continuations: uint,
    dwarf_functions: uint,
    lsda_functions: uint,
    functions_with_issues: uint,
    total_pages: uint,
    undecoded_pages: uint,
    pages_with_issues: uint,
    total_lsda_entries: uint,
    unmatched_lsda_entries: uint,
    unsorted_lsda_entries: uint,
    duplicate_sections: uint,
    overlapping_header_arrays: uint,
    missing_text_anchor: uint,
    text_not_at_header: uint,
  }),
  page: z.strictObject({
    kind: selectionKindSchema,
    offset: uint,
    limit: uint,
    returned: uint,
    total: uint,
    next_offset: uint.nullable(),
  }),
  functions: z.array(machoUnwindFunctionSchema),
  pages: z.array(machoUnwindPageSchema),
  limitations: z.array(z.string().min(1)),
});
export type MachoUnwindRanges = z.infer<typeof machoUnwindRangesSchema>;

export const machoUnwindRangesHasIssues = (
  coverage: Omit<MachoUnwindRanges["coverage"], "status">,
): boolean =>
  coverage.functions_with_issues +
    coverage.undecoded_pages +
    coverage.pages_with_issues +
    coverage.unmatched_lsda_entries +
    coverage.unsorted_lsda_entries +
    coverage.duplicate_sections +
    coverage.overlapping_header_arrays +
    coverage.missing_text_anchor +
    coverage.text_not_at_header >
  0;
