import { z } from "zod";

export const objectiveCDispatchSchema = z.strictObject({
  selector: z.string().min(1),
  stub_address: z.string().min(1),
  selector_reference_address: z.string().min(1),
  selector_string_address: z.string().min(1),
  dispatcher_slot_address: z.string().min(1),
  dispatcher: z.literal("objc_msgSend"),
  provenance: z.literal("ghidra-arm64-macho-objc-stub-bytes"),
});

export const nativeCallClassificationSchema = z.strictObject({
  classification: z.enum(["none", "unknown", "direct", "objective_c"]),
  provider_type: z.number().int(),
  provenance: z.string().min(1),
});

export const nativeCallReferenceSchema = nativeCallClassificationSchema.extend({
  source_address: z.string(),
  target_address: z.string(),
});
export type NativeCallReference = z.infer<typeof nativeCallReferenceSchema>;
