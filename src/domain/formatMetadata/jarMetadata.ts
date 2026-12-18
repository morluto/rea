import { z } from "zod";

export const jarManifestMetadataSchema = z.strictObject({
  kind: z.literal("jar-manifest"),
  status: z.enum([
    "present",
    "absent",
    "ambiguous",
    "incomplete-directory",
    "unreadable",
    "limit",
    "malformed",
  ]),
  multi_release: z.boolean().nullable(),
  manifest_path: z.string().nullable(),
  limit_bytes: z.int().positive().nullable(),
});

export type JarManifestMetadata = z.infer<typeof jarManifestMetadataSchema>;
