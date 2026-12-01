import { z } from "zod";

import {
  completeOrUnknownCoverageSchema,
  knownCoverageStatusSchema,
} from "../coverage.js";
import { jsonObjectSchema, jsonValueSchema } from "../jsonValue.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { decodeOpenStepQuotedString } from "../propertyListOpenStep.js";

export const appleLocalizationInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema
    .exactOptional()
    .describe(
      "Absolute app bundle, directory, .strings, .stringsdict or .xcstrings path on the REA host. Omit to inspect the active .app bundle.",
    ),
  key_filter: z
    .string()
    .min(1)
    .exactOptional()
    .describe("Case-sensitive substring of a localization key."),
  value_filter: z
    .string()
    .min(1)
    .exactOptional()
    .describe(
      "Case-sensitive substring of a value, format string, or any variation value.",
    ),
  offset: z.int().min(0).default(0).describe("First matching entry to return."),
  max_entries: z
    .int()
    .min(1)
    .max(10_000)
    .default(200)
    .describe("Maximum matching entries to return."),
  max_files: z
    .int()
    .min(1)
    .max(10_000)
    .default(256)
    .describe(
      "Maximum table files to attempt to decode, in source path order.",
    ),
  max_members: z
    .int()
    .min(1)
    .max(1_000_000)
    .default(50_000)
    .describe(
      "Maximum filesystem entries to examine when inventorying directories.",
    ),
  max_input_bytes: z
    .int()
    .min(1)
    .max(256 * 1024 * 1024)
    .default(16 * 1024 * 1024)
    .describe(
      "Maximum total source bytes to read for tables and Info.plist files.",
    ),
  max_plist_decode_bytes: z
    .int()
    .min(1)
    .max(256 * 1024 * 1024)
    .default(64 * 1024 * 1024)
    .describe(
      "Maximum estimated in-memory representation of any one localization plist.",
    ),
  max_entry_bytes: z
    .int()
    .min(1)
    .max(64 * 1024 * 1024)
    .default(512 * 1024)
    .describe(
      "Maximum serialized bytes of returned entry rows. Rerun at the next offset for more rows.",
    ),
});

export type AppleLocalizationInput = z.infer<
  typeof appleLocalizationInputSchema
>;

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const path = z.string().min(1);
const format = z.enum([
  "openstep-strings",
  "xml-plist",
  "binary-plist",
  "string-catalog-json",
]);
const sourceFormat = {
  source_format: format,
  encoding: z.enum(["utf-8", "utf-16le", "utf-16be"]).exactOptional(),
  source_language: z.string().exactOptional(),
  version: z.string().exactOptional(),
};

const interfaceBuilderKeySchema = z.strictObject({
  object_id: z.string(),
  property: z.string(),
  class: z.string().exactOptional(),
  basis: z.enum(["export-comment", "key-shape-inference"]),
  candidate_documents: z.array(path),
  nskey_match_basis: z.literal("observed-convention"),
});

const variationSchema = z.strictObject({
  kind: z.string(),
  cases: jsonObjectSchema.describe(
    "Source case keys mapped to value, state, and nested rules where present.",
  ),
  missing_other: z.literal(true).exactOptional(),
});

const stringTableEntrySchema = z.strictObject({
  ...sourceFormat,
  bundle_path: path.nullable(),
  localization: z.string().nullable(),
  table: z.string(),
  key: z.string(),
  value: z.string().nullable(),
  source_file: path,
  comment: z.string().exactOptional(),
  state: z.string().exactOptional(),
  format_key: z.string().exactOptional(),
  variations: z.array(variationSchema).exactOptional(),
  variables: z
    .array(
      z.strictObject({
        name: z.string(),
        spec_type: z.string(),
        value_type: z.string().exactOptional(),
        variation: variationSchema,
      }),
    )
    .exactOptional(),
  substitutions: z
    .array(
      z.strictObject({
        name: z.string(),
        arg_num: z.int(),
        format_specifier: z.string(),
        variations: z.array(variationSchema),
      }),
    )
    .exactOptional(),
  interface_builder: interfaceBuilderKeySchema.exactOptional(),
  base_info_plist_value: jsonValueSchema.exactOptional(),
});

const tableFileSchema = z.strictObject({
  path,
  bundle_path: path.nullable(),
  localization: z.string().nullable(),
  table: z.string(),
  extension: z.enum([".strings", ".stringsdict", ".xcstrings", ".loctable"]),
  source_format: sourceFormat.source_format.exactOptional(),
  encoding: sourceFormat.encoding,
  source_language: sourceFormat.source_language,
  version: sourceFormat.version,
  sha256: digest.exactOptional(),
  status: z.enum([
    "decoded",
    "invalid",
    "unsupported",
    "unreadable",
    "conflict",
    "not-followed",
    "limit",
  ]),
  limitation: z.string().exactOptional(),
});

const bundleSchema = z.strictObject({
  path,
  info_plist: z.strictObject({
    path: path.nullable(),
    sha256: digest.exactOptional(),
    status: z.enum(["decoded", "absent", "unknown", "unreadable"]),
  }),
  CFBundleDevelopmentRegion: jsonValueSchema.exactOptional(),
  CFBundleLocalizations: jsonValueSchema.exactOptional(),
  localizations: z.array(
    z.strictObject({
      directory: path,
      localization: z.string(),
      files: z.array(path),
    }),
  ),
});

export const appleLocalizationResultSchema = z.strictObject({
  target_path: path,
  target_kind: z.enum(["directory", "file"]),
  bundles: z.array(bundleSchema),
  files: z.array(tableFileSchema),
  entries: z.array(stringTableEntrySchema),
  coverage: z.strictObject({
    inventory: completeOrUnknownCoverageSchema,
    decoding: knownCoverageStatusSchema,
    files_seen: z.int().nonnegative(),
    files_attempted: z.int().nonnegative(),
    files_decoded: z.int().nonnegative(),
    files_truncated: z.int().nonnegative(),
    total_entries: z.int().nonnegative(),
    matching_entries: z.int().nonnegative(),
    returned_entries: z.int().nonnegative(),
    offset: z.int().nonnegative(),
    next_offset: z.int().nonnegative().nullable(),
    entries_truncated: z.boolean(),
    entry_bytes_limited: z.boolean(),
    plural_rules_missing_other: z.int().nonnegative(),
  }),
  limitations: z.array(z.string()),
});

export type AppleLocalizationResult = z.infer<
  typeof appleLocalizationResultSchema
>;
export type AppleLocalizationFile = z.infer<typeof tableFileSchema>;
export type AppleLocalizationBundle = z.infer<typeof bundleSchema>;
export type AppleLocalizationEntry = z.infer<typeof stringTableEntrySchema>;

const XCODE_OBJECT_ID =
  /^(?:[A-Za-z0-9]{3}-[A-Za-z0-9]{2}-[A-Za-z0-9]{3}|[0-9]+)$/u;
const EXPORT_FIELD =
  /(?:^|[;\r\n])\s*([^\s=;]+)\s*=\s*("(?:\\[\s\S]|[^"\\])*")\s*(?=;|$)/gu;

/** Interpret an IB export comment and key together; a key shape alone is inferred. */
export const interfaceBuilderLocalizationKey = (
  key: string,
  comment: string | undefined,
  documents: readonly string[],
): z.infer<typeof interfaceBuilderKeySchema> | undefined => {
  const dot = key.indexOf(".");
  if (dot <= 0 || dot === key.length - 1) return undefined;
  const object_id = key.slice(0, dot);
  const property = key.slice(dot + 1);
  const fields = new Map<string, string>();
  for (const [, name, value] of comment?.matchAll(EXPORT_FIELD) ?? [])
    if (name === "ObjectID" || name === "Class")
      fields.set(name, decodeOpenStepQuotedString(value!));
  const commentId = fields.get("ObjectID");
  const className = fields.get("Class");
  if (commentId !== undefined && commentId !== object_id) return undefined;
  const confirmed = commentId === object_id && className !== undefined;
  if (!confirmed && !XCODE_OBJECT_ID.test(object_id)) return undefined;
  return {
    object_id,
    property,
    ...(confirmed ? { class: className } : {}),
    basis: confirmed ? "export-comment" : "key-shape-inference",
    candidate_documents: [...documents],
    nskey_match_basis: "observed-convention",
  };
};
