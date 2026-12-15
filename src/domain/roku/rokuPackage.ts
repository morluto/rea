import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
} from "../parameterBudget.js";
import { z } from "zod";
import type { AnalysisSettingLimit } from "../analysisSettings.js";

import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { coverageStatusSchema } from "../coverage.js";

/** Format identity for typed Roku developer package parse failures. */
export const ROKU_PACKAGE_FORMAT = "roku-package";

const uint = z.number().int().min(0).max(0xffffffff);

/** Hard ceiling on the caller-selected input read budget. */
export const MAX_INSPECT_ROKU_PACKAGE_FILE_BYTES = 536870912;
/** Hard ceiling on ZIP members inventoried in one package. */
export const MAX_INSPECT_ROKU_PACKAGE_ENTRIES = 65536;
/** Hard ceiling on decoded manifest bytes. */
export const MAX_INSPECT_ROKU_PACKAGE_MANIFEST_BYTES = 1024 * 1024;
/** Hard ceiling on decoded bytes of one BrightScript or SceneGraph XML member. */
export const MAX_INSPECT_ROKU_PACKAGE_SOURCE_BYTES = 16 * 1024 * 1024;
/** Hard ceiling on the JSON bytes of the facts one package report retains. */
export const MAX_INSPECT_ROKU_PACKAGE_REPORT_BYTES = 512 * 1024 * 1024;

/** Each per-call budget's schema bounds and omitted value. */
export const ROKU_PACKAGE_BUDGETS = {
  max_file_bytes: {
    unit: "bytes",
    minimum: 16,
    maximum: MAX_INSPECT_ROKU_PACKAGE_FILE_BYTES,
    default_value: 67108864,
  },
  max_entries: {
    unit: "count",
    minimum: 1,
    maximum: MAX_INSPECT_ROKU_PACKAGE_ENTRIES,
    default_value: 4096,
  },
  max_manifest_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: MAX_INSPECT_ROKU_PACKAGE_MANIFEST_BYTES,
    default_value: 65536,
  },
  max_source_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: MAX_INSPECT_ROKU_PACKAGE_SOURCE_BYTES,
    default_value: 1048576,
  },
  max_report_bytes: {
    unit: "bytes",
    minimum: 1024,
    maximum: MAX_INSPECT_ROKU_PACKAGE_REPORT_BYTES,
    default_value: 67108864,
  },
} as const;
export type RokuPackageBudget = keyof typeof ROKU_PACKAGE_BUDGETS;

/** The per-call control that stopped a package read, from the schema's bounds. */
export const rokuPackageBudgetLimit =
  parameterBudgetLimitFor<RokuPackageBudget>(ROKU_PACKAGE_BUDGETS);

/** Path-derived ZIP member kinds for a Roku developer package. */
export const ROKU_MEMBER_KINDS = [
  "manifest",
  "brightscript",
  "scenegraph_xml",
  "image",
  "font",
  "nested_archive",
  "unknown",
] as const;
export type RokuMemberKind = (typeof ROKU_MEMBER_KINDS)[number];

/** BrightScript functions the Roku OS calls to start a channel. */
export const ROKU_ENTRY_POINT_NAMES = [
  "main",
  "runuserinterface",
  "runscreensaver",
] as const;

/** CreateObject components that open network connections. */
export const ROKU_NETWORK_OBJECTS = [
  "roUrlTransfer",
  "roStreamSocket",
  "roDataGramSocket",
] as const;

/** Logical ZIP path with unified separators and without a leading `./`. */
export const rokuPackageLogicalPath = (name: string): string =>
  name.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");

/** True when a ZIP name leaves the package root or is an absolute path. */
export const rokuPackagePathTraverses = (name: string): boolean => {
  const logical = rokuPackageLogicalPath(name);
  if (logical.startsWith("/") || /^[a-zA-Z]:(?:\/|$)/u.test(logical))
    return true;
  return logical.split("/").includes("..");
};

/** Folder and suffix conventions for one ZIP member name. */
export const rokuPackagePathKind = (name: string): RokuMemberKind => {
  const logical = rokuPackageLogicalPath(name);
  if (logical === "manifest") return "manifest";
  const lower = logical.toLowerCase();
  if (lower.endsWith(".brs")) return "brightscript";
  if (lower.endsWith(".xml") && lower.startsWith("components/"))
    return "scenegraph_xml";
  if (/\.(?:png|jpe?g|gif|webp|bmp)$/u.test(lower)) return "image";
  if (/\.(?:ttf|otf)$/u.test(lower)) return "font";
  if (/\.(?:zip|pkg|gz|tgz|tar|squashfs)$/u.test(lower))
    return "nested_archive";
  return "unknown";
};

/** Complete bounded inspection of one Roku developer package ZIP. */
export const inspectRokuPackageInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a Roku developer package ZIP",
  ),
  max_file_bytes: parameterBudgetSchema(
    ROKU_PACKAGE_BUDGETS.max_file_bytes,
  ).describe("Maximum stable artifact bytes to read (default 64 MiB)"),
  max_entries: parameterBudgetSchema(ROKU_PACKAGE_BUDGETS.max_entries).describe(
    "Maximum ZIP entries to inventory; exceeding the budget fails without partial success",
  ),
  max_manifest_bytes: parameterBudgetSchema(
    ROKU_PACKAGE_BUDGETS.max_manifest_bytes,
  ).describe(
    "Maximum expanded bytes to decode for the root manifest; exceeding the budget fails without partial success",
  ),
  max_source_bytes: parameterBudgetSchema(
    ROKU_PACKAGE_BUDGETS.max_source_bytes,
  ).describe(
    "Maximum expanded bytes decoded for one BrightScript or SceneGraph XML member; a larger member is listed as unparsed",
  ),
  max_report_bytes: parameterBudgetSchema(
    ROKU_PACKAGE_BUDGETS.max_report_bytes,
  ).describe(
    "Maximum JSON bytes of indexed facts (functions, calls, components, inventory) kept for one package; exceeding the budget fails without partial success",
  ),
});

const nullableText = z.string().min(1).nullable();
const line = z.number().int().positive();

const manifestEntrySchema = z.strictObject({
  key: z.string().min(1),
  value: z.string(),
  raw: z.string(),
  line,
});

const bsConstSchema = z.strictObject({
  name: z.string().min(1),
  value: z.boolean().nullable(),
  raw: z.string(),
});

const scriptIncludeSchema = z.strictObject({
  uri: z.string(),
  path: nullableText,
  present: z.boolean(),
});

const interfaceFieldSchema = z.strictObject({
  id: z.string().min(1),
  type: nullableText,
  on_change: nullableText,
  always_notify: nullableText,
  alias: nullableText,
});

const componentSchema = z.strictObject({
  name: z.string().min(1),
  extends: nullableText,
  extends_component: z.boolean(),
  path: z.string().min(1),
  line: line.nullable(),
  interface_fields: z.array(interfaceFieldSchema),
  interface_functions: z.array(z.string().min(1)),
  scripts: z.array(scriptIncludeSchema),
  inline_scripts: uint,
});

const functionSchema = z.strictObject({
  name: z.string().min(1),
  kind: z.enum(["function", "sub"]),
  line,
  end_line: line.nullable(),
  calls: z.array(z.string().min(1)),
});

const observeFieldSchema = z.strictObject({
  line,
  field: nullableText,
  handler: nullableText,
});

const networkUseSchema = z.strictObject({
  line,
  object: z.enum(ROKU_NETWORK_OBJECTS),
});

const sourceFileSchema = z.strictObject({
  path: z.string().min(1),
  bytes: uint,
  functions: z.array(functionSchema),
  observe_field: z.array(observeFieldSchema),
  network_uses: z.array(networkUseSchema),
});

const entryPointSchema = z.strictObject({
  name: z.string().min(1),
  path: z.string().min(1),
  line,
});

const unparsedMemberSchema = z.strictObject({
  path: z.string().min(1),
  kind: z.enum(ROKU_MEMBER_KINDS),
  reason: z.enum([
    "encrypted",
    "traverses",
    "duplicate",
    "oversized",
    "expansion_budget",
    "not_utf8",
    "malformed_xml",
    "unsupported_xml",
    "xml_depth_limit",
    "nested_archive",
  ]),
  detail: z.string().exactOptional(),
});

const contentSchema = z.strictObject({
  name: z.string().min(1),
  path: z.string().min(1),
  uncompressed_size: z.number().int().nonnegative().nullable(),
  compressed_size: z.number().int().nonnegative().nullable(),
  encrypted: z.boolean(),
  kind: z.enum(ROKU_MEMBER_KINDS),
  traverses: z.boolean(),
});

const memberKindCountsSchema = z.strictObject(
  Object.fromEntries(ROKU_MEMBER_KINDS.map((kind) => [kind, uint])) as Record<
    RokuMemberKind,
    typeof uint
  >,
);

/** Observed Roku package manifest, SceneGraph graph and BrightScript index. */
export const rokuPackageSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256: digestSchema,
    bytes: uint,
  }),
  manifest: z
    .strictObject({
      path: z.literal("manifest"),
      bytes: uint.nullable(),
    })
    .nullable(),
  identity: z
    .strictObject({
      title: nullableText,
      major_version: nullableText,
      minor_version: nullableText,
      build_version: nullableText,
      version: nullableText,
      ui_resolutions: z.array(z.string().min(1)),
      bs_const: z.array(bsConstSchema),
    })
    .nullable(),
  manifest_entries: z.array(manifestEntrySchema),
  components: z.array(componentSchema),
  duplicate_component_names: z.array(z.string().min(1)),
  extends_cycles: z.array(z.array(z.string().min(1)).min(1)),
  source_files: z.array(sourceFileSchema),
  entry_points: z.array(entryPointSchema),
  contents: z.array(contentSchema),
  member_kind_counts: memberKindCountsSchema,
  unparsed_members: z.array(unparsedMemberSchema),
  duplicate_paths: z.array(z.string().min(1)),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    entries: uint,
    examined_source_bytes: uint,
  }),
  limitations: z.array(z.string().min(1)).min(1),
});

export type RokuPackage = z.infer<typeof rokuPackageSchema>;
export type InspectRokuPackageInput = z.infer<
  typeof inspectRokuPackageInputSchema
>;

/** Effective provider input; setting provenance stays internal to execution. */
export interface ResolvedRokuPackageInput extends InspectRokuPackageInput {
  readonly budgetLimits?: Partial<
    Record<"max_entries" | "max_report_bytes", AnalysisSettingLimit>
  >;
}
