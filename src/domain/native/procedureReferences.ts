import { z } from "zod";
import { procedureIdentitySchema } from "./procedureInfo.js";
import {
  referenceEdgeSchema,
  unresolvedCallSchema,
} from "./nativeReference.js";

export const referenceRangeSchema = z
  .strictObject({ start: z.string(), end: z.string() })
  .describe("Selected target bytes, both ends included.");

export const referenceRangeSize = z
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER)
  .optional()
  .describe("Incoming only: bytes to cover from the address. Ghidra only.");

export const validateReferenceRange = (
  value: { readonly direction: string; readonly size?: number | undefined },
  context: z.RefinementCtx,
): void => {
  if (value.size !== undefined && value.direction !== "incoming")
    context.addIssue({
      code: "custom",
      path: ["size"],
      message: "size requires direction incoming",
    });
};

export const procedureReferencesSchema = z.object({
  procedure: procedureIdentitySchema,
  direction: z.enum(["incoming", "outgoing"]),
  reference_kinds_available: z.boolean(),
  unresolved_calls: z.array(unresolvedCallSchema),
  references: z.array(referenceEdgeSchema),
  range: referenceRangeSchema.exactOptional(),
});
