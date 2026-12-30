import { z } from "zod";

import { offset, uint32 } from "./primitives.js";

export const REGF_DIAGNOSTIC_KINDS = [
  "dirty",
  "checksum_mismatch",
  "unsupported_version",
  "bins_size_unaligned",
  "root_cell_outside_bins",
  "bins_past_end",
  "trailing_bytes",
  "trailing_zero_bytes",
  "bad_bin_signature",
  "bad_bin_size",
  "bin_offset_mismatch",
  "bad_cell_size",
  "cell_past_bin",
  "read_budget_exhausted",
  "bin_limit_reached",
] as const;
export const regfDiagnosticKindSchema = z.enum(REGF_DIAGNOSTIC_KINDS);
export type RegfDiagnosticKind = z.infer<typeof regfDiagnosticKindSchema>;

export const REGF_DIAGNOSTIC_LIMIT = 64;

export const regfDiagnosticSchema = z.strictObject({
  kind: regfDiagnosticKindSchema,
  offset,
  detail: z.string().max(512),
});
export type RegfDiagnostic = z.infer<typeof regfDiagnosticSchema>;

export const regfTraversalSchema = z.enum([
  "walked",
  "stopped",
  "budget_exhausted",
  "not_walked",
]);
export type RegfTraversal = z.infer<typeof regfTraversalSchema>;

export const regfHiveMetadataSchema = z.strictObject({
  kind: z.literal("regf-hive"),
  file_size: offset,
  major_version: uint32,
  minor_version: uint32,
  file_format: uint32,
  primary_sequence: uint32,
  secondary_sequence: uint32,
  sequences_match: z.boolean(),
  checksum: z.strictObject({
    stored: uint32,
    computed: uint32,
    matches: z.boolean(),
  }),
  last_written_filetime: z.string().regex(/^[0-9]{1,20}$/u),
  last_written: z.string().nullable(),
  embedded_file_name: z.string().max(64).nullable(),
  root_cell_offset: uint32,
  hive_bins_data_size: uint32,
  hive_bins_end: offset,
  bin_count: offset,
  cell_count: offset,
  allocated_cell_count: offset,
  free_cell_count: offset,
  traversal: regfTraversalSchema,
  diagnostics: z.array(regfDiagnosticSchema).max(REGF_DIAGNOSTIC_LIMIT),
  diagnostics_omitted: offset,
});
export type RegfHiveMetadata = z.infer<typeof regfHiveMetadataSchema>;

export const regfHiveBinMetadataSchema = z.strictObject({
  kind: z.literal("regf-hive-bin"),
  index: offset,
  file_offset: offset,
  size: uint32,
  bin_offset: uint32,
  cell_count: offset,
  allocated_cell_count: offset,
  free_cell_count: offset,
  allocated_bytes: offset,
  free_bytes: offset,
  cells_examined: z.boolean(),
  stopped_at: offset.nullable(),
});
export type RegfHiveBinMetadata = z.infer<typeof regfHiveBinMetadataSchema>;
