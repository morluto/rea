import { z } from "zod";

const u16 = z.int().min(0).max(65_535);

export const jvmClassMetadataSchema = z.strictObject({
  kind: z.literal("jvm-class"),
  internal_name: z.string().nullable(),
  major_version: u16,
  minor_version: u16,
  access_flags: u16,
  constant_pool_slots: u16,
  interface_count: u16,
  field_count: u16,
  method_count: u16,
  attribute_count: u16,
});

export type JvmClassMetadata = z.infer<typeof jvmClassMetadataSchema>;
