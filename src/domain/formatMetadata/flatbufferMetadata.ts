import { z } from "zod";

import {
  FLATBUFFER_MAX_DIAGNOSTICS,
  FLATBUFFER_MAX_FIELDS,
  FLATBUFFER_MAX_FIELDS_PER_TABLE,
  FLATBUFFER_MAX_STRING_PREVIEW_BYTES,
  FLATBUFFER_MAX_TABLES,
} from "../flatbuffer/flatbufferLimits.js";

const uint32 = z.number().int().min(0).max(0xffffffff);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const fieldKind = z.enum(["scalar", "string", "vector", "table", "unknown"]);

export const flatBufferFieldSummarySchema = z.strictObject({
  slot: z.number().int().min(0).max(0xffff),
  offset: z.number().int().min(0).max(0xffff),
  kind: fieldKind,
  target_offset: count.nullable(),
  length: count.nullable(),
  element_kind: fieldKind.nullable(),
  preview: z.string().max(FLATBUFFER_MAX_STRING_PREVIEW_BYTES).nullable(),
});
export type FlatBufferFieldSummaryMetadata = z.infer<
  typeof flatBufferFieldSummarySchema
>;

export const flatBufferTableSummarySchema = z.strictObject({
  path: z.string().min(1),
  offset: count,
  vtable_offset: count,
  vtable_bytes: z.number().int().min(4).max(0xffff),
  table_bytes: z.number().int().min(4).max(0xffff),
  fields: z
    .array(flatBufferFieldSummarySchema)
    .max(FLATBUFFER_MAX_FIELDS_PER_TABLE),
});
export type FlatBufferTableSummaryMetadata = z.infer<
  typeof flatBufferTableSummarySchema
>;

export const flatBufferDiagnosticSchema = z.strictObject({
  offset: count,
  code: z.enum([
    "truncated",
    "vtable-out-of-bounds",
    "table-out-of-bounds",
    "field-out-of-bounds",
    "invalid-field-offset",
    "invalid-string",
    "invalid-vector",
    "limit-exceeded",
  ]),
  message: z.string().min(1),
});
export type FlatBufferDiagnosticMetadata = z.infer<
  typeof flatBufferDiagnosticSchema
>;

export const flatbufferMetadataSchema = z.strictObject({
  kind: z.literal("flatbuffer"),
  file_bytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  file_identifier: z
    .string()
    .length(4)
    .regex(/^[\x20-\x7e]{4}$/u)
    .nullable(),
  root_offset: uint32,
  table_count: z.number().int().min(0).max(FLATBUFFER_MAX_TABLES),
  field_count: z.number().int().min(0).max(FLATBUFFER_MAX_FIELDS),
  string_count: count,
  vector_count: count,
  truncated: z.boolean(),
  tables: z.array(flatBufferTableSummarySchema).max(FLATBUFFER_MAX_TABLES),
  diagnostics: z
    .array(flatBufferDiagnosticSchema)
    .max(FLATBUFFER_MAX_DIAGNOSTICS),
});
export type FlatBufferMetadata = z.infer<typeof flatbufferMetadataSchema>;
