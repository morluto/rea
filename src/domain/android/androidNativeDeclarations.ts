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
  declared_as: z.literal("jna-interface").exactOptional(),
});

export const androidJnaRegistrationSchema = z.strictObject({
  class_names: z.array(z.string().min(1)),
  other_class_sources: z.array(z.string().min(1)),
  mapping: z.enum(["direct", "interface"]),
  call_site: z.strictObject({
    class_name: z.string().min(1),
    method_name: z.string().min(1),
    descriptor: dexDescriptorSchema,
    dex_entry: z.string().min(1),
    code_unit_offset: count,
  }),
  library_names: z.array(z.string()),
  other_name_sources: z.array(z.string().min(1)),
  custom_options: z.boolean(),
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
  jna_registrations: z.array(androidJnaRegistrationSchema),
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
