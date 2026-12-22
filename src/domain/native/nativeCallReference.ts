import { z } from "zod";
import { nativeAddressObservationSchema } from "./nativeAddress.js";

export const objectiveCDispatchSchema = z.strictObject({
  selector: z.string().min(1),
  stub_address: nativeAddressObservationSchema,
  selector_reference_address: nativeAddressObservationSchema,
  selector_string_address: nativeAddressObservationSchema,
  dispatcher_slot_address: nativeAddressObservationSchema,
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
