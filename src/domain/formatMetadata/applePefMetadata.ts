import { z } from "zod";
import {
  PEF_IMPORT_LIBRARY_OPTIONS,
  PEF_MAX_INLINE_EXPORTED_SYMBOLS,
  PEF_MAX_INLINE_IMPORTED_LIBRARIES,
  PEF_MAX_INLINE_IMPORTED_SYMBOLS,
  PEF_MAX_SECTIONS,
  PEF_MAX_STRING_BYTES,
  PEF_SECTION_KINDS,
  PEF_SHARE_KINDS,
  PEF_SYMBOL_CLASSES,
} from "../apple/pef.js";
import { offset, uint8, uint16, uint32 } from "./primitives.js";

const int16 = z.number().int().min(-0x8000).max(0x7fff);
const int32 = z.number().int().min(-0x8000_0000).max(0x7fff_ffff);

const pefSectionSchema = z.strictObject({
  index: uint16,
  name: z.string().max(PEF_MAX_STRING_BYTES).nullable(),
  name_offset: int32,
  default_address: uint32,
  total_size: uint32,
  unpacked_size: uint32,
  packed_size: uint32,
  container_offset: uint32,
  section_kind: z.enum(PEF_SECTION_KINDS),
  section_kind_code: uint8,
  share_kind: z.enum(PEF_SHARE_KINDS),
  share_kind_code: uint8,
  alignment_power: uint8,
  alignment_bytes: offset.nullable(),
  reserved_a: uint8,
  in_bounds: z.boolean(),
});

const pefImportedLibrarySchema = z.strictObject({
  name: z.string().max(PEF_MAX_STRING_BYTES).nullable(),
  name_offset: uint32,
  old_imp_version: uint32,
  current_version: uint32,
  imported_symbol_count: uint32,
  first_imported_symbol: uint32,
  options: uint8,
  option_names: z.array(z.enum(PEF_IMPORT_LIBRARY_OPTIONS)),
  unknown_options: uint8,
});

const pefImportedSymbolSchema = z.strictObject({
  name: z.string().max(PEF_MAX_STRING_BYTES).nullable(),
  name_offset: uint32,
  symbol_class: z.enum(PEF_SYMBOL_CLASSES),
  symbol_class_code: uint8,
  weak: z.boolean(),
});

const pefExportedSymbolSchema = z.strictObject({
  name: z.string().max(PEF_MAX_STRING_BYTES).nullable(),
  name_offset: uint32,
  name_length: uint16,
  symbol_class: z.enum(PEF_SYMBOL_CLASSES),
  symbol_class_code: uint8,
  symbol_value: uint32,
  section_index: int16,
});

const pefLoaderSchema = z.strictObject({
  section_index: uint16,
  main_section: int32,
  main_offset: uint32,
  init_section: int32,
  init_offset: uint32,
  term_section: int32,
  term_offset: uint32,
  imported_library_count: uint32,
  total_imported_symbol_count: uint32,
  reloc_section_count: uint32,
  reloc_instr_offset: uint32,
  loader_strings_offset: uint32,
  export_hash_offset: uint32,
  export_hash_table_power: uint32,
  exported_symbol_count: uint32,
  imported_libraries: z
    .array(pefImportedLibrarySchema)
    .max(PEF_MAX_INLINE_IMPORTED_LIBRARIES),
  omitted_imported_libraries: offset,
  imported_symbols: z
    .array(pefImportedSymbolSchema)
    .max(PEF_MAX_INLINE_IMPORTED_SYMBOLS),
  omitted_imported_symbols: offset,
  exported_symbols: z
    .array(pefExportedSymbolSchema)
    .max(PEF_MAX_INLINE_EXPORTED_SYMBOLS),
  omitted_exported_symbols: offset,
});

/**
 * Classic Mac OS PEF (`Joy!peff`) container header, section table, and CFM
 * loader tables. Pattern-initialized data is not expanded and relocations are
 * not applied.
 */
export const applePefMetadataSchema = z.strictObject({
  kind: z.literal("apple-pef"),
  tag1: z.literal("Joy!"),
  tag2: z.literal("peff"),
  architecture: z.string().length(4).nullable(),
  architecture_hex: z
    .string()
    .regex(/^[0-9a-f]{8}$/u)
    .nullable(),
  format_version: uint32,
  date_time_stamp: uint32,
  date_time_stamp_iso: z.string().nullable(),
  old_def_version: uint32,
  old_imp_version: uint32,
  current_version: uint32,
  section_count: uint16,
  inst_section_count: uint16,
  reserved_a: uint32,
  sections: z.array(pefSectionSchema).max(PEF_MAX_SECTIONS),
  loader: pefLoaderSchema.nullable(),
});
export type ApplePefMetadata = z.infer<typeof applePefMetadataSchema>;

/** One PEF container header or stored section range. */
export const applePefEntryMetadataSchema = z.strictObject({
  kind: z.literal("apple-pef-entry"),
  role: z.enum(["header", "section"]),
  section_index: uint16.nullable(),
  section_kind: z.enum(PEF_SECTION_KINDS).nullable(),
  default_address: uint32.nullable(),
  total_size: uint32.nullable(),
  unpacked_size: uint32.nullable(),
  packed_size: uint32.nullable(),
  alignment_power: uint8.nullable(),
});
export type ApplePefEntryMetadata = z.infer<typeof applePefEntryMetadataSchema>;
