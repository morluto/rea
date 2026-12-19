import { z } from "zod";

import { knownCoverageStatusSchema } from "../coverage.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

const uint = z.number().int().min(0).max(0xffffffff);
const hexRva = z.string().regex(/^0x[0-9a-f]+$/u);
const hexVa = z.string().regex(/^0x[0-9a-f]+$/u);

export const MAX_INSPECT_PE_UNWIND_FILE_BYTES = 536870912;
export const MAX_INSPECT_PE_UNWIND_PAGE = 4096;
export const MAX_PE_UNWIND_CHAIN_DEPTH = 32;

export const PE_X64_RUNTIME_FUNCTION_BYTES = 12;

export const PE_UNWIND_LIMITATIONS = {
  codes:
    "Unwind codes are counted, not evaluated; handler and frame facts are not decoded.",
  leaf: "Leaf functions that need no unwind data have no entry, so a missing entry does not establish that no function starts there.",
  absent: "The image declares no exception directory (data directory 3).",
  machine:
    "Only the x64 RUNTIME_FUNCTION layout is decoded; this machine's exception directory uses another entry format.",
  trailing:
    "Trailing bytes shorter than one 12-byte RUNTIME_FUNCTION entry at the end of the exception directory were not decoded.",
} as const;

export const PE_UNWIND_ENTRY_BUDGET = {
  minimum: 1,
  maximum: 16_777_216,
  default_value: 2_097_152,
  unit: "count",
} as const satisfies ParameterBudget;

export const peUnwindEntryLimit = (
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit("max_entries", PE_UNWIND_ENTRY_BUDGET, effectiveValue);

export const inspectPeUnwindRangesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a PE32+ image",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(64)
    .max(MAX_INSPECT_PE_UNWIND_FILE_BYTES)
    .default(67108864)
    .describe(
      "Maximum bytes this reader reads from the artifact: headers, directories and the ranges they reference (default 64 MiB). The file may be larger; its one hashing pass is not counted",
    ),
  max_entries: parameterBudgetSchema(PE_UNWIND_ENTRY_BUDGET).describe(
    "Maximum exception-directory entries to decode (default 2097152); a larger directory fails without partial success",
  ),
  kind: z
    .enum(["all", "primary", "chained", "issues"])
    .default("all")
    .describe(
      "Return every entry, only primary function entries, only chained fragments, or only entries with issues; counts always cover every entry",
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
    .max(MAX_INSPECT_PE_UNWIND_PAGE)
    .default(64)
    .describe("Maximum entries to return in this page; 0 returns counts only"),
});
export type InspectPeUnwindRangesInput = z.infer<
  typeof inspectPeUnwindRangesInputSchema
>;

export const peUnwindIssueSchema = z.enum([
  "empty_range",
  "unsorted",
  "overlaps_previous",
  "unwind_unmapped",
  "unwind_version_unknown",
  "unwind_codes_unmapped",
  "chain_parent_missing",
  "chain_parent_mismatch",
  "chain_cycle",
]);

const parentSchema = z.strictObject({
  begin_rva: hexRva,
  end_rva: hexRva,
  unwind_rva: hexRva,
  index: uint.nullable(),
});

export const peUnwindEntrySchema = z.strictObject({
  index: uint,
  begin_rva: hexRva,
  end_rva: hexRva,
  unwind_rva: hexRva,
  kind: z.enum(["primary", "chained", "unknown"]),
  unwind_version: z.number().int().min(0).max(7).nullable(),
  unwind_flags: z
    .array(z.enum(["ehandler", "uhandler", "chaininfo"]))
    .nullable(),
  unwind_code_count: z.number().int().min(0).max(255).nullable(),
  parent: parentSchema.nullable(),
  primary_index: uint.nullable(),
  issues: z.array(peUnwindIssueSchema),
});
export type PeUnwindEntry = z.infer<typeof peUnwindEntrySchema>;

export const peUnwindRangesSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  format: z.enum(["pe32", "pe32-plus"]),
  machine: uint,
  image_base: hexVa,
  address_space: z.literal("rva"),
  exception_directory: z.strictObject({
    status: z.enum(["present", "absent", "unsupported_machine"]),
    rva: hexRva.nullable(),
    size: uint.nullable(),
    file_offset: uint.nullable(),
    section: z.string().nullable(),
  }),
  coverage: z.strictObject({
    status: knownCoverageStatusSchema,
    total_entries: uint,
    primary_entries: uint,
    chained_entries: uint,
    unknown_entries: uint,
    entries_with_issues: uint,
    trailing_bytes: uint,
  }),
  page: z.strictObject({
    kind: z.enum(["all", "primary", "chained", "issues"]),
    offset: uint,
    limit: uint,
    returned: uint,
    total: uint,
    next_offset: uint.nullable(),
  }),
  entries: z.array(peUnwindEntrySchema),
  limitations: z.array(z.string().min(1)),
});
export type PeUnwindRanges = z.infer<typeof peUnwindRangesSchema>;
