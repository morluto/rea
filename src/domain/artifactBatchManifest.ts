import { z } from "zod";
import { artifactIntegrityPolicySchema } from "./artifactIntegrityPolicy.js";
import { artifactReaderLimitsInputSchema } from "./artifactReaderLimits.js";
import {
  espFlashAddressSchema,
  validateEspFlashSelection,
} from "./firmware/espFlashSelection.js";
import { jsonCallerPathSchema } from "./localPath.js";
import { ARTIFACT_FORMAT_HINTS } from "./targetFormats.js";

export const artifactBatchConcurrencySchema = z
  .int()
  .min(1)
  .max(8)
  .default(4)
  .brand<"ArtifactBatchConcurrency">();

const artifactBatchItemSchema = z
  .strictObject({
    id: z.string().regex(/\S/u, "Provide a nonblank artifact ID"),
    path: jsonCallerPathSchema,
    format: z.enum(ARTIFACT_FORMAT_HINTS).optional(),
    flash_offset: espFlashAddressSchema.optional(),
    partition_table_offset: espFlashAddressSchema.optional(),
    integrity_policy: artifactIntegrityPolicySchema.unwrap().exactOptional(),
    artifact_limits: artifactReaderLimitsInputSchema.exactOptional(),
  })
  .superRefine(validateEspFlashSelection);

export const artifactBatchManifestSchema = z.strictObject({
  items: z.array(artifactBatchItemSchema).superRefine((items, context) => {
    const seen = new Set<string>();
    for (const [index, { id }] of items.entries()) {
      if (seen.has(id))
        context.addIssue({
          code: "custom",
          path: [index, "id"],
          message: "Artifact IDs must be unique within the manifest.",
        });
      seen.add(id);
    }
  }),
});

export type ArtifactBatchManifest = z.output<
  typeof artifactBatchManifestSchema
>;
export type ArtifactBatchConcurrency = z.output<
  typeof artifactBatchConcurrencySchema
>;
