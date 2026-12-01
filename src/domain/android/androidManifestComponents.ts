import { z } from "zod";
import { knownCoverageStatusSchema } from "../coverage.js";

/** Component declarations, not effective installation or runtime state. */
/**
 * Android renders a manifest with `@resource`, `?attr` and `${placeholder}`
 * values left unresolved, so a declaration carrying one names no value.
 */
export const containsUnresolvedManifestToken = (value: string): boolean =>
  value.includes("@") || value.includes("?") || value.includes("${");

export const ANDROID_COMPONENT_KINDS = [
  "activity",
  "activity-alias",
  "service",
  "receiver",
  "provider",
] as const;
export type AndroidComponentKind = (typeof ANDROID_COMPONENT_KINDS)[number];

/** Positions in retained decoded manifest text; offset counts UTF-16 code units. */
/**
 * Android manifest and text results report known coverage: `partial` records
 * a parse failure, truncation or detail limit the producer observed, so they
 * never report `unknown`.
 */

export const androidManifestLocationSchema = z.strictObject({
  line: z.int().positive(),
  column: z.int().positive(),
  offset: z.int().nonnegative(),
});
export type AndroidManifestLocation = z.output<
  typeof androidManifestLocationSchema
>;

export const androidIntentDataSchema = z.strictObject({
  location: androidManifestLocationSchema.nullable(),
  scheme: z.string().nullable(),
  host: z.string().nullable(),
  port: z.string().nullable(),
  path: z.string().nullable(),
  path_prefix: z.string().nullable(),
  path_pattern: z.string().nullable(),
  path_advanced_pattern: z.string().nullable(),
  path_suffix: z.string().nullable(),
  mime_type: z.string().nullable(),
});
export const androidIntentFilterSchema = z.strictObject({
  source_index: z.int().nonnegative(),
  location: androidManifestLocationSchema.nullable(),
  /** Exact declaration, including resource references; no effective priority claim. */
  priority: z.string().nullable(),
  actions: z.array(z.string()),
  categories: z.array(z.string()),
  data: z.array(androidIntentDataSchema),
  coverage: knownCoverageStatusSchema,
});
export const androidComponentMetadataSchema = z.strictObject({
  name: z.string().nullable(),
  location: androidManifestLocationSchema.nullable(),
});

export const androidManifestComponentSchema = z.strictObject({
  kind: z.enum(ANDROID_COMPONENT_KINDS),
  declared_name: z.string(),
  name: z.string(),
  exported: z.boolean().nullable(),
  exported_default: z.boolean().nullable(),
  permission: z.string().nullable(),
  permission_source: z.enum(["component", "application", "none", "unknown"]),
  /**
   * Provider-level `android:readPermission`/`android:writePermission` overrides.
   * Older Evidence predates this projection, so an absent value is unknown.
   */
  permission_overrides: z
    .enum(["none", "read", "write", "read-write", "unknown"])
    .default("unknown"),
  /**
   * Provider child `<path-permission>` guards. `present` means at least one
   * path guard declares a permission; the paths and values stay in the
   * manifest text. Older Evidence predates this projection, so an absent
   * value is unknown.
   */
  path_permissions: z.enum(["none", "present", "unknown"]).default("unknown"),
  intent_filter_count: z.int().nonnegative(),
  actions: z.array(z.string()),
  categories: z.array(z.string()),
  foreground_service_type: z.string().nullable(),
  authorities: z.array(z.string()).nullable(),
  target_activity: z.string().nullable(),
  declaration_coverage: knownCoverageStatusSchema,
  declaration_index: z.int().nonnegative(),
  location: androidManifestLocationSchema.nullable(),
  enabled: z.boolean().nullable(),
  enabled_declaration: z.string().nullable(),
  process: z.string().nullable(),
  grant_uri_permissions: z.boolean().nullable(),
  grant_uri_permissions_declaration: z.string().nullable(),
  intent_filters: z.array(androidIntentFilterSchema),
  meta_data: z.array(androidComponentMetadataSchema),
});
export type AndroidManifestComponent = Readonly<
  z.output<typeof androidManifestComponentSchema>
>;
export const androidManifestComponentsSchema = z.strictObject({
  status: z.enum([...knownCoverageStatusSchema.options, "unavailable"]),
  items: z.array(androidManifestComponentSchema),
  limitations: z.array(z.string()),
});
export type AndroidManifestComponentInventory = Readonly<
  z.output<typeof androidManifestComponentsSchema>
>;
