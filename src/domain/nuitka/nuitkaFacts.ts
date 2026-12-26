import { z } from "zod";

const offset = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const uint32 = z.number().int().min(0).max(0xffff_ffff);
const hexBytes = z.string().regex(/^(?:[0-9a-f]{2})*$/u);

export const nuitkaMetadataSchema = z.strictObject({
  kind: z.literal("nuitka"),
  layout_family: z.enum(["kax-kay-stream", "toc"]).nullable(),
  layout_revision: z.string().nullable(),
  carrier: z
    .enum([
      "appended-tail",
      "pe-certificate-overlay",
      "elf-section",
      "macho-section",
      "pe-resource",
      "pe-section",
    ])
    .nullable(),
  carrier_resource_type: z.number().int().min(0).max(0xffff).nullable(),
  carrier_resource_id: z.union([z.string(), z.number()]).nullable(),
  carrier_section: z.string().nullable(),
  compile_mode: z.enum([
    "onefile",
    "standalone",
    "module",
    "accelerated",
    "unknown",
  ]),
  nuitka_version: z.string().nullable(),
  python_version: z.string().nullable(),
  entry_module: z.string().nullable(),
  payload_offset: offset.nullable(),
  payload_size: offset.nullable(),
  payload_end: offset.nullable(),
  payload_compression: z.enum(["none", "zstd", "unknown"]),
  payload_archive_mode: z.enum([
    "none",
    "single-stream",
    "per-file-zstd",
    "unknown",
  ]),
  payload_checksum_layout: z.enum(["with-crc32", "without-crc32", "unknown"]),
  payload_encrypted: z.boolean(),
  toc_offset: offset.nullable(),
  toc_size: offset.nullable(),
  body_offset: offset.nullable(),
  body_size: offset.nullable(),
  zero_padding_bytes: offset,
  trailing_carrier_bytes: offset.nullable(),
  entry_layout: z
    .enum([
      "stream-with-crc32",
      "stream-without-crc32",
      "toc-with-crc32",
      "toc-without-crc32",
    ])
    .nullable(),
  certificate_table_offset: offset.nullable(),
  machine: uint32.nullable(),
  evidence_source: z.enum([
    "carrier-layout",
    "named-section",
    "pe-resource",
    "pe-section",
    "module-metadata",
  ]),
});
export type NuitkaMetadata = z.infer<typeof nuitkaMetadataSchema>;

export const nuitkaNestedFormatSchema = z.strictObject({
  format: z.enum(["nuitka", "pyinstaller"]),
  offset: offset,
  length: offset,
  layout: z.string().nullable(),
  python_version: z.string().nullable(),
  nuitka: nuitkaMetadataSchema.exactOptional(),
});
export type NuitkaNestedFormat = z.infer<typeof nuitkaNestedFormatSchema>;

export const nuitkaEntryMetadataSchema = z.strictObject({
  kind: z.literal("nuitka-entry"),
  entry_index: uint32,
  source_name: z.string(),
  source_name_hex: hexBytes,
  encoding: z.enum(["utf-8", "windows-utf16le", "unknown"]),
  flags: uint32.nullable(),
  executable: z.boolean().nullable(),
  symlink: z.boolean().nullable(),
  link_target: z.string().nullable(),
  link_target_hex: hexBytes.nullable(),
  checksum_declared: z.boolean(),
  crc32: uint32.nullable(),
  compressed_size: offset.nullable(),
  content_origin: z.enum([
    "toc-body",
    "kax-stream",
    "kay-stream",
    "kay-per-file",
  ]),
  relative_offset: offset.nullable(),
  nested: nuitkaNestedFormatSchema.exactOptional(),
});
export type NuitkaEntryMetadata = z.infer<typeof nuitkaEntryMetadataSchema>;

export const nuitkaFormatClaimSchema = z.strictObject({
  format: z.string(),
  layout: z.string().nullable(),
  offset: offset.nullable(),
  length: offset.nullable(),
  evidence: z.array(z.string()),
});
export type NuitkaFormatClaim = z.infer<typeof nuitkaFormatClaimSchema>;

export const nuitkaBytecodeChunkSchema = z.strictObject({
  present: z.boolean(),
  size: offset.nullable(),
  code_object_count: offset.nullable(),
});

export const nuitkaConstantsBlobFactsSchema = z.strictObject({
  carrier: z.enum(["pe-rt-rcdata-3", "headerless-incbin", "section"]),
  offset,
  size: offset.nullable(),
  crc32: uint32.nullable(),
  crc_status: z.enum(["verified", "mismatch", "absent", "unverified"]),
  protection: z.enum(["open-source", "commercial-data-hiding", "unknown"]),
  chunk_count: offset.nullable(),
  chunk_name: z.string().nullable(),
  bytecode_chunk: nuitkaBytecodeChunkSchema.nullable(),
  limitations: z.array(z.string()),
});
export type NuitkaConstantsBlobFacts = z.infer<
  typeof nuitkaConstantsBlobFactsSchema
>;

const nuitkaFloatValueFields = {
  float_value: z.number().nullable(),
  float_bits_hex: hexBytes,
  float_special: z
    .enum([
      "positive-zero",
      "negative-zero",
      "positive-nan",
      "negative-nan",
      "positive-infinity",
      "negative-infinity",
    ])
    .nullable(),
};

export const NUITKA_CONSTANT_VALUE_KINDS = [
  "text",
  "bytes",
  "bytearray",
  "blob-data",
  "bool",
  "int",
  "float",
  "complex",
  "none",
  "container",
  "builtin",
  "code-object",
  "unknown",
] as const;

export const nuitkaConstantValueSchema = z.discriminatedUnion("value_kind", [
  z.strictObject({
    value_kind: z.literal("text"),
    text: z.string().nullable(),
    text_hex: hexBytes,
    text_byte_length: offset,
  }),
  z.strictObject({
    value_kind: z.literal("bytes"),
    bytes_hex: hexBytes,
    bytes_length: offset,
  }),
  z.strictObject({
    value_kind: z.literal("bytearray"),
    bytes_hex: hexBytes,
    bytes_length: offset,
  }),
  z.strictObject({
    value_kind: z.literal("blob-data"),
    data_hex: hexBytes,
    data_length: offset,
  }),
  z.strictObject({ value_kind: z.literal("bool"), bool_value: z.boolean() }),
  z.strictObject({
    value_kind: z.literal("int"),
    integer_decimal: z.string(),
  }),
  z.strictObject({
    value_kind: z.literal("float"),
    ...nuitkaFloatValueFields,
  }),
  z.strictObject({
    value_kind: z.literal("complex"),
    real: z.strictObject(nuitkaFloatValueFields),
    imag: z.strictObject(nuitkaFloatValueFields),
  }),
  z.strictObject({ value_kind: z.literal("none") }),
  z.strictObject({
    value_kind: z.literal("container"),
    container_kind: z.enum([
      "tuple",
      "list",
      "dict",
      "set",
      "frozenset",
      "frozendict",
      "slice",
      "range",
      "generic-alias",
      "union-type",
    ]),
    element_count: offset,
  }),
  z.strictObject({
    value_kind: z.literal("builtin"),
    reference: z.enum(["anonymous", "special", "named", "exception"]),
    index: offset.nullable(),
    name: z.string().nullable(),
  }),
  z.strictObject({
    value_kind: z.literal("code-object"),
    code_kind: z.enum(["function", "module", "class", "generator-expression"]),
    name: z.string(),
    line_number: offset,
    variable_count: offset.nullable(),
    argument_count: offset,
    keyword_only_count: offset,
    positional_only_count: offset,
    qualname: z.string().nullable(),
    free_variable_count: offset.nullable(),
    flags: z.array(z.string()),
  }),
  z.strictObject({ value_kind: z.literal("unknown"), tag_hex: z.string() }),
]);
export type NuitkaConstantValue = z.infer<typeof nuitkaConstantValueSchema>;

export const nuitkaConstantFactsSchema = z.strictObject({
  module_ref: uint32,
  index: uint32,
  // domain-vocabulary: per-value decode outcome defined by the constants
  decoded: z.enum(["complete", "partial", "undecoded"]),
  source_offset: offset,
  value: nuitkaConstantValueSchema,
  repeats_previous: z.boolean(),
  limitations: z.array(z.string()),
});
export type NuitkaConstantFacts = z.infer<typeof nuitkaConstantFactsSchema>;

export const nuitkaInventoryPayloadSchema = z.strictObject({
  size: offset,
  archive_mode: z.enum(["none", "single-stream", "per-file-zstd", "unknown"]),
  checksum_layout: z.enum(["with-crc32", "without-crc32", "unknown"]),
});
export type NuitkaInventoryPayload = z.infer<
  typeof nuitkaInventoryPayloadSchema
>;

export const nuitkaInventoryModuleSchema = z.strictObject({
  module_ref: uint32,
  owner_occurrence_id: z.string(),
  record_index: uint32,
  module_name: z.string().nullable(),
  source_filename: z.string().nullable(),
  architecture: z.string().nullable(),
  module_kind: z.enum([
    "standalone-entry",
    "runtime-library",
    "compiled-module",
    "data",
    "unknown",
  ]),
  constant_blob: nuitkaConstantsBlobFactsSchema.nullable(),
  protection: z.enum(["open-source", "commercial-data-hiding", "unknown"]),
  evidence_source: z.enum([
    "named-section",
    "pe-resource",
    "symbol",
    "carrier-layout",
    "constants-chunk",
  ]),
  limitations: z.array(z.string()),
});
export type NuitkaInventoryModule = z.infer<typeof nuitkaInventoryModuleSchema>;

export const nuitkaStandaloneFactsSchema = z.strictObject({
  entry_occurrence_id: z.string().nullable(),
  module_occurrence_ids: z.array(z.string()),
  runtime_occurrence_ids: z.array(z.string()),
  data_occurrence_ids: z.array(z.string()),
  evidence_source: z.array(z.string()),
  limitations: z.array(z.string()),
});
export type NuitkaStandaloneFacts = z.infer<typeof nuitkaStandaloneFactsSchema>;

export const nuitkaInventorySchema = z.strictObject({
  format_id: z.literal("nuitka"),
  scope: z.enum(["root", "directory", "members"]),
  subject_occurrence_ids: z.array(z.string()),
  layout_family: z.enum(["kax-kay-stream", "toc"]).nullable(),
  carrier: z
    .enum([
      "appended-tail",
      "pe-certificate-overlay",
      "elf-section",
      "macho-section",
      "pe-resource",
      "pe-section",
    ])
    .nullable(),
  compile_mode: z
    .enum(["onefile", "standalone", "module", "accelerated", "unknown"])
    .nullable(),
  nuitka_version: z.string().nullable(),
  python_version: z.string().nullable(),
  entry_module: z.string().nullable(),
  payload: nuitkaInventoryPayloadSchema.nullable(),
  constants_blob: nuitkaConstantsBlobFactsSchema.nullable(),
  standalone: nuitkaStandaloneFactsSchema.nullable(),
  modules: z.array(nuitkaInventoryModuleSchema),
  constants: z.array(nuitkaConstantFactsSchema),
  unattributed_constant_blobs: z.array(nuitkaConstantsBlobFactsSchema),
  module_listing: z.strictObject({
    // domain-vocabulary: per-blob listing outcome defined by the constants
    status: z.enum(["complete", "truncated", "unknown"]),
    examined_count: z.number().int().nonnegative(),
    limitations: z.array(z.string()),
  }),
  constant_decoding: z.strictObject({
    // domain-vocabulary: per-blob decode outcome defined by the constants
    status: z.enum(["complete", "partial", "undecoded"]),
    decoded_count: z.number().int().nonnegative(),
    partial_count: z.number().int().nonnegative(),
    undecoded_count: z.number().int().nonnegative(),
    limitations: z.array(z.string()),
  }),
  limitations: z.array(z.string()),
  unknowns: z.array(z.string()),
});
export type NuitkaInventory = z.infer<typeof nuitkaInventorySchema>;

export interface NuitkaInventoryModuleDraft extends Omit<
  NuitkaInventoryModule,
  "module_ref" | "owner_occurrence_id"
> {}

export interface NuitkaInventoryDraft {
  readonly layout_family: NuitkaInventory["layout_family"];
  readonly carrier: NuitkaInventory["carrier"];
  readonly compile_mode: NuitkaInventory["compile_mode"];
  readonly nuitka_version: string | null;
  readonly python_version: string | null;
  readonly entry_module: string | null;
  readonly payload: NuitkaInventoryPayload | null;
  readonly constants_blob: NuitkaConstantsBlobFacts | null;
  readonly modules: readonly NuitkaInventoryModuleDraft[];
  readonly constants: readonly {
    readonly module_name: string;
    readonly index: number;
    readonly decoded: NuitkaConstantFacts["decoded"];
    readonly source_offset: number;
    readonly value: NuitkaConstantValue;
    readonly repeats_previous: boolean;
    readonly limitations: readonly string[];
  }[];
  readonly unattributed_constant_blobs: readonly NuitkaConstantsBlobFacts[];
  readonly module_listing: NuitkaInventory["module_listing"];
  readonly constant_decoding: NuitkaInventory["constant_decoding"];
  readonly limitations: readonly string[];
  readonly unknowns: readonly string[];
}

export const nuitkaInventorySummarySchema = z.strictObject({
  layout_family: z.enum(["kax-kay-stream", "toc"]).nullable(),
  carrier: z
    .enum([
      "appended-tail",
      "pe-certificate-overlay",
      "elf-section",
      "macho-section",
      "pe-resource",
      "pe-section",
    ])
    .nullable(),
  compile_mode: z
    .enum(["onefile", "standalone", "module", "accelerated", "unknown"])
    .nullable(),
  member_count: z.number().int().nonnegative(),
  limitation_count: z.number().int().nonnegative(),
  scope: z.enum(["root", "directory", "members"]).exactOptional(),
  subject_count: z.number().int().nonnegative().exactOptional(),
  nuitka_version: z.string().nullable().exactOptional(),
  python_version: z.string().nullable().exactOptional(),
  entry_module: z.string().nullable().exactOptional(),
  payload_size: offset.nullable().exactOptional(),
  archive_mode: z
    .enum(["none", "single-stream", "per-file-zstd", "unknown"])
    .exactOptional(),
  checksum_layout: z
    .enum(["with-crc32", "without-crc32", "unknown"])
    .exactOptional(),
  module_count: z.number().int().nonnegative().exactOptional(),
  constant_count: z.number().int().nonnegative().exactOptional(),
  unattributed_blob_count: z.number().int().nonnegative().exactOptional(),
  // domain-vocabulary: per-blob listing outcome defined by the constants
  module_listing_status: z
    .enum(["complete", "truncated", "unknown"])
    .exactOptional(),
  // domain-vocabulary: per-blob decode outcome defined by the constants
  constant_decoding_status: z
    .enum(["complete", "partial", "undecoded"])
    .exactOptional(),
  protection: z
    .enum(["open-source", "commercial-data-hiding", "unknown"])
    .nullable()
    .exactOptional(),
});

export const nuitkaMemberCheckSchema = z.strictObject({
  occurrence_id: z.string().regex(/^occ_[a-f0-9]{64}$/u),
  status: z.enum(["matched", "not-declared", "mismatched"]),
  algorithm: z.literal("crc32").nullable(),
});
export type NuitkaMemberCheckFact = z.infer<typeof nuitkaMemberCheckSchema>;

export const nuitkaExtractionFactsSchema = z.strictObject({
  member_checks: z.array(nuitkaMemberCheckSchema),
  limitations: z.array(z.string()),
});
export type NuitkaExtractionFacts = z.infer<typeof nuitkaExtractionFactsSchema>;
