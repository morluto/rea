import { z } from "zod";

import { offset, uint8, uint16, uint32 } from "./primitives.js";

const javaSerializedClassSchema = z.strictObject({
  handle: uint32,
  name: z.string().nullable(),
  proxy_interfaces: z.array(z.string()).nullable(),
  serial_version_uid: z
    .string()
    .regex(/^-?\d+$/u)
    .nullable(),
  flags: uint8.nullable(),
  fields: z.array(z.strictObject({ name: z.string(), type: z.string() })),
  super_handle: uint32.nullable(),
  instance_count: uint32,
});

export const javaSerializationMetadataSchema = z.strictObject({
  kind: z.literal("java-serialization"),
  version: uint16,
  file_size: offset,
  parsed_bytes: offset,
  class_count: uint32,
  classes: z.array(javaSerializedClassSchema),
  object_count: uint32,
  array_count: uint32,
  string_count: uint32,
  enum_count: uint32,
  class_object_count: uint32,
  reference_count: uint32,
  block_data_count: uint32,
  block_data_bytes: offset,
  reset_count: uint32,
  exception_count: uint32,
});
export type JavaSerializationMetadata = z.infer<
  typeof javaSerializationMetadataSchema
>;
