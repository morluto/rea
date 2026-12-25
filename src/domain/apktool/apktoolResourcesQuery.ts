import { z } from "zod";

import { nameFilter } from "../analysisView/analysisViewPageFields.js";

export const apktoolStringsViewRequestSchema = z.strictObject({
  kind: z.literal("android-resources"),
  facet: z.literal("strings"),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(64),
  locales: z
    .array(z.string().min(1).nullable())
    .min(1)
    .optional()
    .describe(
      "Decoded tables to read: null for the default table, or a locale exactly as string_tables[].locale reports it. Omit for every decoded table.",
    ),
  names: nameFilter("Exact string resource names"),
  name_prefixes: nameFilter("String resource name prefixes, matched exactly"),
});

export const apktoolManifestViewRequestSchema = z.strictObject({
  kind: z.literal("android-resources"),
  facet: z.literal("manifest"),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().max(65_536).default(16_384),
});

export const apktoolResourceIdsViewRequestSchema = z.strictObject({
  kind: z.literal("android-resources"),
  facet: z.literal("resource_ids"),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(64),
});

export const apktoolResourcesViewRequestSchema = z.discriminatedUnion("facet", [
  apktoolStringsViewRequestSchema,
  apktoolManifestViewRequestSchema,
  apktoolResourceIdsViewRequestSchema,
]);
