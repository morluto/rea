import { z } from "zod";

import { offset, uint32 } from "./primitives.js";

const addressRangeSchema = z.strictObject({
  address: uint32,
  size: uint32,
});

export const psxExeMetadataSchema = z.strictObject({
  kind: z.literal("psx-exe"),
  file_bytes: offset,
  initial_pc: uint32,
  initial_gp: uint32,
  text: addressRangeSchema,
  data: addressRangeSchema,
  bss: addressRangeSchema,
  stack: z.strictObject({ base: uint32, offset: uint32 }),
  initial_sp: uint32.nullable(),
  region_marker: z.string().max(0x7b4),
  region: z.enum(["north-america", "japan", "europe"]).nullable(),
  declared_file_bytes: offset,
  size_agrees: z.boolean(),
});
export type PsxExeMetadata = z.infer<typeof psxExeMetadataSchema>;

export const psxExeEntryMetadataSchema = z.strictObject({
  kind: z.literal("psx-exe-entry"),
  role: z.enum(["header", "text"]),
  load_address: uint32.nullable(),
});
export type PsxExeEntryMetadata = z.infer<typeof psxExeEntryMetadataSchema>;
