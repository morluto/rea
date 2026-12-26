import { z } from "zod";
import { JVM_CLASS_FLAGS } from "../java/jvmAccessFlags.js";

const u16 = z.int().min(0).max(65_535);

export const jvmClassMetadataSchema = z.strictObject({
  kind: z.literal("jvm-class"),
  internal_name: z.string().nullable(),
  this_class_index: u16.positive().exactOptional(),
  super_class_index: u16.exactOptional(),
  super_internal_name: z.string().nullable().exactOptional(),
  major_version: u16,
  minor_version: u16,
  access_flags: u16,
  access_flag_names: z
    .array(z.enum(JVM_CLASS_FLAGS.map(([, name]) => name)))
    .exactOptional(),
  constant_pool_slots: u16,
  interface_count: u16,
  field_count: u16,
  method_count: u16,
  attribute_count: u16,
});

export type JvmClassMetadata = z.infer<typeof jvmClassMetadataSchema>;
