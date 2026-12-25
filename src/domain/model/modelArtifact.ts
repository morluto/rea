import { z } from "zod";
import { localPathStringSchema } from "../localPath.js";
import { digestSchema } from "../digests.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { jsonValueSchema } from "../jsonValue.js";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const decimal = z.string().regex(/^(?:0|[1-9][0-9]*)$/u);

export const modelSourceSchema = z.strictObject({
  path: localPathStringSchema,
  file_size: count,
  header_sha256: digestSchema,
  header_length: count,
  sha256: digestSchema.nullable(),
  bytes_read: count,
  read_scope: z.enum(["header", "full-file"]),
});

const location = {
  source_offset: count,
  source_length: count,
  json_pointer: z.string().nullable(),
};

export const modelMetadataSchema = z.strictObject({
  index: count,
  key: z.string(),
  type: z.string(),
  value: jsonValueSchema,
  element_type: z.string().nullable(),
  element_count: count.nullable(),
  preview_complete: z.boolean(),
  ...location,
});

export const modelTensorSchema = z.strictObject({
  index: count,
  name: z.string(),
  type: z.string(),
  type_id: count.nullable(),
  shape: z.array(decimal),
  data_offset: count.nullable(),
  file_offset: count.nullable(),
  byte_length: count.nullable(),
  parameter_count: decimal,
  byte_length_state: z.enum(["derived", "declared", "unknown"]),
  storage_validation: z.enum(["consistent", "unknown"]),
  ...location,
});

export const modelFormatSchema = z.enum([
  "gguf",
  "safetensors",
  "pytorch-zip",
  "pytorch-legacy",
  "pickle",
]);

const pickleStreamSchema = z.strictObject({
  index: count,
  role: z.enum(["data", "magic", "protocol", "sys-info", "storage-keys"]),
  member: z.string().nullable(),
  file_offset: count.nullable(),
  length: count,
  protocol: count.nullable(),
  opcode_count: count,
  persistent_ids: count,
  trailing_values: count,
});

export const pickleReferenceSchema = z.strictObject({
  index: count,
  stream: count,
  offset: count,
  opcode: z.string(),
  name: z.string().nullable(),
  extension_code: count.exactOptional(),
  allow_listed: z.boolean(),
});

export const pickleSchema = z.strictObject({
  streams: z.array(pickleStreamSchema),
  opcodes: z.array(z.strictObject({ opcode: z.string(), code: count, count })),
  references: z.array(pickleReferenceSchema),
  callables: z.array(
    z.strictObject({
      name: z.string().nullable(),
      extension_code: count.exactOptional(),
      allow_listed: z.boolean(),
      references: count,
      first_stream: count,
      first_offset: count,
    }),
  ),
});

export const pytorchStorageSchema = z.strictObject({
  index: count,
  key: z.string(),
  storage_type: z.string().nullable(),
  dtype: z.string().nullable(),
  location: z.string().nullable(),
  element_count: decimal.nullable(),
  byte_length: count.nullable(),
  record: z.string().nullable(),
  record_bytes: count.nullable(),
  file_offset: count.nullable(),
  validation: z.enum(["consistent", "unknown"]),
});

export const pytorchSchema = z.strictObject({
  layout: z.enum(["zip", "legacy"]),
  archive_prefix: z.string().nullable(),
  records: z.array(
    z.strictObject({
      name: z.string(),
      role: z.enum([
        "data-pickle",
        "version",
        "byteorder",
        "serialization-id",
        "format-version",
        "storage-alignment",
        "storage",
        "other",
      ]),
      bytes: count.nullable(),
      value: z.string().nullable(),
    }),
  ),
  storages: z.array(pytorchStorageSchema),
});

export const dcpStorageMetaSchema = z.strictObject({
  checkpoint_id: z.string().nullable(),
  save_id: z.string().nullable(),
  load_id: z.string().nullable(),
  modules: z.array(z.string()),
});

export const dcpChunkSchema = z.strictObject({
  index: count,
  fqn: z.string(),
  offsets: z.array(decimal),
  sizes: z.array(decimal),
});

export const dcpStorageRowSchema = z.strictObject({
  index: count,
  fqn: z.string(),
  chunk_offset: z.array(decimal).nullable(),
  chunk_index: count.nullable(),
  relative_path: z.string(),
  offset: count,
  length: count,
  transform_descriptors: z.array(z.string()).nullable(),
});

export const distributedCheckpointSchema = z.strictObject({
  root_class: z.string().nullable(),
  version: z.string().nullable(),
  storage_meta: dcpStorageMetaSchema.nullable(),
  bytes_entries: z.array(z.string()),
  chunks: z.array(dcpChunkSchema),
  storages: z.array(dcpStorageRowSchema),
});

export const modelArtifactObjectSchema = z.strictObject({
  artifact: modelSourceSchema,
  format: modelFormatSchema,
  version: count.nullable(),
  byte_order: z.enum(["little", "big"]).nullable(),
  alignment: count.nullable(),
  tensor_data_offset: count.nullable(),
  metadata: z.array(modelMetadataSchema),
  tensors: z.array(modelTensorSchema),
  totals: z.strictObject({
    confidence: z.literal("derived"),
    parameter_count: decimal,
    tensor_bytes: count.nullable(),
    by_type: z.array(
      z.strictObject({
        type: z.string(),
        tensors: count,
        parameter_count: decimal,
        bytes: count.nullable(),
      }),
    ),
  }),
  coverage: z.strictObject({
    header: z.literal("complete"),
    tensor_data: z.literal("not-interpreted"),
    array_values: knownCoverageStatusSchema,
    tensor_ranges: knownCoverageStatusSchema,
    storage_sizes: knownCoverageStatusSchema,
  }),
  pickle: pickleSchema.optional(),
  pytorch: pytorchSchema.optional(),
  distributed_checkpoint: distributedCheckpointSchema.optional(),
  limitations: z.array(z.string()),
});

export const modelArtifactPartialTensorSchema = modelTensorSchema.extend({
  data_offset: modelTensorSchema.shape.data_offset.unwrap(),
  file_offset: modelTensorSchema.shape.file_offset.nullable(),
  storage_validation: z.enum([
    ...modelTensorSchema.shape.storage_validation.options,
    "not-established",
  ]),
});

export const modelArtifactPartialSchema = z.strictObject({
  kind: z.literal("model-artifact-partial"),
  artifact: z.strictObject({
    path: localPathStringSchema,
    observed_file_size: count,
    header_sha256: z.null(),
    sha256: z.null(),
    file_identity: z.literal("unverified"),
  }),
  format: modelFormatSchema,
  version: count.nullable(),
  byte_order: z.enum(["little", "big"]).nullable(),
  alignment: count.nullable(),
  declared_metadata_count: count.nullable(),
  declared_tensor_count: count.nullable(),
  metadata: z.array(modelMetadataSchema),
  tensor_declarations: z.array(modelArtifactPartialTensorSchema),
  tensors: z.array(modelTensorSchema),
  pickle: pickleSchema.optional(),
  pytorch: pytorchSchema.optional(),
  distributed_checkpoint: distributedCheckpointSchema.optional(),
  coverage: z.strictObject({
    header: knownCoverageStatusSchema,
    metadata: z.enum(["not-started", ...knownCoverageStatusSchema.options]),
    tensors: z.enum(["not-started", ...knownCoverageStatusSchema.options]),
  }),
  limitations: z.array(z.string()),
});

export const modelArtifactSchema = modelArtifactObjectSchema.superRefine(
  (report, context) => {
    const collections = [
      { name: "metadata", rows: report.metadata, identity: "key" },
      { name: "tensors", rows: report.tensors, identity: "name" },
      { name: "totals.by_type", rows: report.totals.by_type, identity: "type" },
    ] as const;
    for (const { name, rows, identity } of collections) {
      const seen = new Set<string>();
      const prefix = name.split(".");
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index]!;
        if ("index" in row && row.index !== index) {
          context.addIssue({
            code: "custom",
            path: [...prefix, index, "index"],
            message: "Model row index must equal its source position",
          });
          return;
        }
        const value =
          identity === "key" && "key" in row
            ? row.key
            : identity === "name" && "name" in row
              ? row.name
              : row.type;
        if (seen.has(value)) {
          context.addIssue({
            code: "custom",
            path: [...prefix, index, identity],
            message: "Model collection identities must be unique",
          });
          return;
        }
        seen.add(value);
      }
    }
  },
);

export type ModelArtifact = z.infer<typeof modelArtifactSchema>;
export type ModelTensor = z.infer<typeof modelTensorSchema>;
export type LocatedModelTensor = ModelTensor & {
  data_offset: number;
  file_offset: number;
};
export type ModelMetadata = z.infer<typeof modelMetadataSchema>;
export type ModelArtifactPartial = z.infer<typeof modelArtifactPartialSchema>;
export type PickleFacts = z.infer<typeof pickleSchema>;
export type PytorchFacts = z.infer<typeof pytorchSchema>;
export type DistributedCheckpointFacts = z.infer<
  typeof distributedCheckpointSchema
>;
export type ModelArtifactPartialTensor = z.infer<
  typeof modelArtifactPartialTensorSchema
>;
export interface ModelArtifactInput {
  readonly path: string;
  readonly hash: "header" | "full";
  readonly max_pickle_opcodes?: number | undefined;
  readonly max_pickle_memo_entries?: number | undefined;
}
