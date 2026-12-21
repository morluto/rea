import { z } from "zod";
import { byteRange, offset, uint16, uint32, uint8 } from "./primitives.js";

const mqlPropertySlotSchema = z.strictObject({
  offset,
  state: z.enum(["declared", "empty", "malformed"]),
  text: z.string().max(128).nullable(),
});

const mqlUnknownHeaderFieldSchema = z.strictObject({
  offset,
  width: z.union([z.literal(2), z.literal(4)]),
  value: uint32,
});

export const mqlProgramMetadataSchema = z.strictObject({
  kind: z.literal("mql-program"),
  container: z.enum(["ex4", "ex5"]),
  program_type: z.enum(["script", "expert", "library", "indicator", "unknown"]),
  program_type_code: uint8,
  build: uint16,
  properties: z.strictObject({
    copyright: mqlPropertySlotSchema,
    link: mqlPropertySlotSchema,
    version: mqlPropertySlotSchema,
  }),
  body: byteRange,
  resource_count: uint32,
  resource_section: byteRange.nullable(),
  unknown_header_fields: z.array(mqlUnknownHeaderFieldSchema),
});
export type MqlProgramMetadata = z.infer<typeof mqlProgramMetadataSchema>;

export const mqlProgramEntryMetadataSchema = z.strictObject({
  kind: z.literal("mql-program-entry"),
  role: z.enum(["body", "resource"]),
  table_index: uint32.nullable(),
  name: z.string().max(64).nullable(),
  resource_kind: uint32.nullable(),
  record_index: uint32.nullable(),
  unpacked_size: uint32.nullable(),
});
export type MqlProgramEntryMetadata = z.infer<
  typeof mqlProgramEntryMetadataSchema
>;
