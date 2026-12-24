import { coverageStatusSchema } from "../coverage.js";
import { z } from "zod";
import { dexDescriptorSchema } from "./dexTypes.js";

const count = z.int().nonnegative().safe();

export const androidNativeDeclarationSchema = z.strictObject({
  source_index: count,
  class_name: z.string().min(1),
  method_name: z.string().min(1),
  descriptor: dexDescriptorSchema,
  dex_entry: z.string().min(1),
  dex_entry_index: count,
  class_index: count,
  method_index: count,
});

export const androidManifestSplitsSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("observed"),
    required_split_types: z.array(z.string().min(1)),
    split_required: z.boolean(),
  }),
  z.strictObject({ status: z.literal("unknown"), reason: z.string().min(1) }),
]);

export const androidNativeDeclarationsSchema = z.strictObject({
  scope: z.literal("apk-root-dex-declarations"),
  methods: z.array(androidNativeDeclarationSchema),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    dex_entries: count,
    examined_dex_entries: count,
    examined_classes: count,
    examined_methods: count,
  }),
  unknowns: z.array(z.string()),
  manifest_splits: androidManifestSplitsSchema,
});

export type AndroidNativeDeclarations = z.infer<
  typeof androidNativeDeclarationsSchema
>;
