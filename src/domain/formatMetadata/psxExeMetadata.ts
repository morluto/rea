import { z } from "zod";

import { offset, uint32 } from "./primitives.js";

const addressRangeSchema = z.strictObject({
  address: uint32,
  size: uint32,
});

/**
 * PlayStation executable (PS-X EXE) header. Addresses are as stored; REA does
 * not apply them as a load base.
 */
export const psxExeMetadataSchema = z.strictObject({
  kind: z.literal("psx-exe"),
  file_bytes: offset,
  /** Initial program counter at 0x10. */
  initial_pc: uint32,
  /** Initial global pointer (r28) at 0x14. Zero commonly means unset. */
  initial_gp: uint32,
  /** Where the loader copies the text from file offset 0x800. */
  text: addressRangeSchema,
  /** Data range at 0x20; usually zero because data ships inside the text. */
  data: addressRangeSchema,
  /** Range the loader clears at 0x28. */
  bss: addressRangeSchema,
  /** Stack base at 0x30 and offset at 0x34. */
  stack: z.strictObject({ base: uint32, offset: uint32 }),
  /** `base + offset` when the base is non-zero; null when the loader keeps its own stack. */
  initial_sp: uint32.nullable(),
  /** Printable ASCII of the marker at 0x4C, up to the first NUL. */
  region_marker: z.string().max(0x7b4),
  /** Named only when the marker is one of the three licensed region strings. */
  region: z.enum(["north-america", "japan", "europe"]).nullable(),
  /** `0x800 + text.size`, the length the header declares. */
  declared_file_bytes: offset,
  /** Whether the file length equals {@link declared_file_bytes}. */
  size_agrees: z.boolean(),
});
export type PsxExeMetadata = z.infer<typeof psxExeMetadataSchema>;

/** One stored range of a PS-X EXE: the header or the text image. */
export const psxExeEntryMetadataSchema = z.strictObject({
  kind: z.literal("psx-exe-entry"),
  role: z.enum(["header", "text"]),
  /** RAM address of the member's first byte; null for the header. */
  load_address: uint32.nullable(),
});
export type PsxExeEntryMetadata = z.infer<typeof psxExeEntryMetadataSchema>;
