import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
} from "../parameterBudget.js";
import { z } from "zod";

import { hasMachoMagic } from "../apple/machoContainer.js";
import { hasElfMagic, matchesMagic } from "../binaryContainer.js";
import { hasDosMzMagic } from "../dosMz.js";
import { hasGzipMagic } from "../tarFormat.js";
import { isJvmClassFile } from "../java/jvmClassFile.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { coverageStatusSchema } from "../coverage.js";
import { hasZipSignature } from "../zipPackageFormat.js";
import { zipLogicalPath } from "../zipLogicalPath.js";

export const VSIX_PACKAGE_FORMAT = "vsix-package";

const uint = z.number().int().min(0).max(0xffffffff);

export const MAX_INSPECT_VSIX_PACKAGE_FILE_BYTES = 536870912;
export const MAX_INSPECT_VSIX_PACKAGE_ENTRIES = 65536;
export const MAX_INSPECT_VSIX_PACKAGE_MANIFEST_BYTES = 16 * 1024 * 1024;
export const MAX_INSPECT_VSIX_PACKAGE_MEMBER_BYTES = 16 * 1024 * 1024;
export const VSIX_COMMANDS_CAP = 32;

export const VSIX_PACKAGE_BUDGETS = {
  max_file_bytes: {
    unit: "bytes",
    minimum: 16,
    maximum: MAX_INSPECT_VSIX_PACKAGE_FILE_BYTES,
    default_value: 67108864,
  },
  max_entries: {
    unit: "count",
    minimum: 1,
    maximum: MAX_INSPECT_VSIX_PACKAGE_ENTRIES,
    default_value: 4096,
  },
  max_manifest_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: MAX_INSPECT_VSIX_PACKAGE_MANIFEST_BYTES,
    default_value: 1048576,
  },
  max_xml_nodes: {
    unit: "count",
    minimum: 1,
    maximum: 1_572_864,
    default_value: 1_048_576,
  },
  max_json_values: {
    unit: "count",
    minimum: 1,
    maximum: 2_097_152,
    default_value: 1_048_576,
  },
  max_member_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: MAX_INSPECT_VSIX_PACKAGE_MEMBER_BYTES,
    default_value: 1048576,
  },
} as const;
export type VsixPackageBudget = keyof typeof VSIX_PACKAGE_BUDGETS;

export const vsixPackageBudgetLimit =
  parameterBudgetLimitFor<VsixPackageBudget>(VSIX_PACKAGE_BUDGETS);

export const VSIX_INTERESTING_MEMBER_KINDS = [
  "native_addon",
  "wasm",
  "executable",
  "shell_script",
  "nested_archive",
] as const;
export type VsixInterestingMemberKind =
  (typeof VSIX_INTERESTING_MEMBER_KINDS)[number];

export const VSIX_MEMBER_KINDS = [
  "vsixmanifest",
  "package_json",
  "content_types",
  "opc",
  "signature",
  "javascript",
  ...VSIX_INTERESTING_MEMBER_KINDS,
  "unknown",
] as const;
export type VsixMemberKind = (typeof VSIX_MEMBER_KINDS)[number];

export const isVsixInterestingMemberKind = (
  kind: VsixMemberKind,
): kind is VsixInterestingMemberKind =>
  (VSIX_INTERESTING_MEMBER_KINDS as readonly string[]).includes(kind);

/** True when a ZIP name leaves the package root or is an absolute path. */
export const vsixPackagePathTraverses = (name: string): boolean => {
  const logical = zipLogicalPath(name);
  if (logical.startsWith("/") || /^[a-zA-Z]:(?:\/|$)/u.test(logical))
    return true;
  return logical.split("/").includes("..");
};

const fileName = (logical: string): string => {
  const slash = logical.lastIndexOf("/");
  return slash === -1 ? logical : logical.slice(slash + 1);
};

export const vsixPackagePathKind = (name: string): VsixMemberKind => {
  const logical = zipLogicalPath(name);
  const lower = logical.toLowerCase();
  if (lower === "[content_types].xml") return "content_types";
  if (lower === "extension.vsixmanifest") return "vsixmanifest";
  if (lower === "extension/package.json") return "package_json";
  if (
    lower === "extension.signature.p7s" ||
    lower === ".signature.manifest" ||
    lower.endsWith("/extension.signature.p7s") ||
    lower.endsWith("/.signature.manifest")
  )
    return "signature";
  if (
    lower === "_rels/.rels" ||
    lower.startsWith("_rels/") ||
    lower.endsWith(".rels")
  )
    return "opc";
  const base = fileName(lower);
  if (base.endsWith(".node")) return "native_addon";
  if (base.endsWith(".wasm")) return "wasm";
  if (
    base.endsWith(".sh") ||
    base.endsWith(".bash") ||
    base.endsWith(".ps1") ||
    base.endsWith(".cmd") ||
    base.endsWith(".bat")
  )
    return "shell_script";
  if (
    base.endsWith(".exe") ||
    base.endsWith(".com") ||
    base.endsWith(".dll") ||
    base.endsWith(".dylib") ||
    /\.so(?:\.\d+)*$/u.test(base)
  )
    return "executable";
  if (
    base.endsWith(".zip") ||
    base.endsWith(".vsix") ||
    base.endsWith(".nupkg") ||
    base.endsWith(".jar") ||
    base.endsWith(".war") ||
    base.endsWith(".ear") ||
    base.endsWith(".tar") ||
    base.endsWith(".gz") ||
    base.endsWith(".tgz") ||
    base.endsWith(".7z") ||
    base.endsWith(".rar")
  )
    return "nested_archive";
  if (base.endsWith(".js") || base.endsWith(".cjs") || base.endsWith(".mjs"))
    return "javascript";
  return "unknown";
};

const WASM_MAGIC = Uint8Array.of(0, 0x61, 0x73, 0x6d);
const SEVEN_ZIP_MAGIC = Uint8Array.of(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c);
const RAR4_MAGIC = Uint8Array.of(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00);
const RAR5_MAGIC = Uint8Array.of(
  0x52,
  0x61,
  0x72,
  0x21,
  0x1a,
  0x07,
  0x01,
  0x00,
);

export const vsixMemberMagicKind = (
  bytes: Uint8Array,
): VsixMemberKind | undefined => {
  if (bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21)
    return "shell_script";
  if (bytes.length < 4) return undefined;
  if (matchesMagic(bytes, WASM_MAGIC)) return "wasm";
  if (
    hasElfMagic(bytes) ||
    hasDosMzMagic(bytes) ||
    (hasMachoMagic(bytes) && !isJvmClassFile(bytes))
  )
    return "executable";
  if (
    hasZipSignature(bytes) ||
    hasGzipMagic(bytes) ||
    matchesMagic(bytes, SEVEN_ZIP_MAGIC) ||
    matchesMagic(bytes, RAR4_MAGIC) ||
    matchesMagic(bytes, RAR5_MAGIC)
  )
    return "nested_archive";
  return undefined;
};

export const vsixActivationIsEager = (event: string): boolean =>
  event === "*" || event === "onStartupFinished";

export const inspectVsixPackageInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a VS Code .vsix package",
  ),
  max_file_bytes: parameterBudgetSchema(
    VSIX_PACKAGE_BUDGETS.max_file_bytes,
  ).describe("Maximum stable artifact bytes to read (default 64 MiB)"),
  max_entries: parameterBudgetSchema(VSIX_PACKAGE_BUDGETS.max_entries).describe(
    "Maximum ZIP entries to inventory; exceeding the budget fails without partial success",
  ),
  max_manifest_bytes: parameterBudgetSchema(
    VSIX_PACKAGE_BUDGETS.max_manifest_bytes,
  ).describe(
    "Maximum expanded bytes to decode for extension.vsixmanifest and extension/package.json; exceeding the budget fails without partial success",
  ),
  max_xml_nodes: parameterBudgetSchema(
    VSIX_PACKAGE_BUDGETS.max_xml_nodes,
  ).describe(
    "XML node limit for extension.vsixmanifest, including attributes and text",
  ),
  max_json_values: parameterBudgetSchema(
    VSIX_PACKAGE_BUDGETS.max_json_values,
  ).describe(
    "JSON value limit per manifest or title catalog, including keys and containers",
  ),
  max_member_bytes: parameterBudgetSchema(
    VSIX_PACKAGE_BUDGETS.max_member_bytes,
  ).describe(
    "Maximum expanded bytes hashed for one native addon, wasm, executable, shell script, or nested archive; exceeding the budget lists the member without a digest",
  ),
});

const nullableText = z.string().min(1).nullable();

const identityFieldSchema = z.strictObject({
  field: z.string().min(1),
  vsixmanifest: nullableText,
  package_json: nullableText,
});

const entryPointSchema = z.strictObject({
  path: z.string().min(1),
  present: z.boolean(),
});

const activationEventSchema = z.strictObject({
  event: z.string().min(1),
  eager: z.boolean(),
});

const contributeKeySchema = z.strictObject({
  name: z.string().min(1),
  count: uint,
});

const contributeCommandSchema = z.strictObject({
  command: nullableText,
  title: nullableText,
  default_title: z
    .string()
    .min(1)
    .exactOptional()
    .describe(
      "Default localized title from extension/package.nls.json for a manifest title key.",
    ),
});

const declaredIdsSchema = z.strictObject({
  vsixmanifest: z.array(z.string().min(1)).nullable(),
  package_json: z.array(z.string().min(1)).nullable(),
  disagreement: z.boolean(),
});

const workspaceCapabilitySchema = z
  .strictObject({
    supported: nullableText,
    description: nullableText,
  })
  .nullable();

const assetSchema = z.strictObject({
  type: nullableText,
  path: nullableText,
  present: z.boolean().nullable(),
});

const contentSchema = z.strictObject({
  name: z.string().min(1),
  path: z.string().min(1),
  uncompressed_size: z.number().int().nonnegative().nullable(),
  compressed_size: z.number().int().nonnegative().nullable(),
  encrypted: z.boolean(),
  kind: z.enum(VSIX_MEMBER_KINDS),
  traverses: z.boolean(),
});

const interestingMemberSchema = z.strictObject({
  path: z.string().min(1),
  kind: z.enum(VSIX_INTERESTING_MEMBER_KINDS),
  bytes: z.number().int().nonnegative().nullable(),
  sha256: digestSchema.nullable(),
  classification: z.enum(["observed", "inferred"]),
});

const memberKindCountsSchema = z.strictObject(
  Object.fromEntries(VSIX_MEMBER_KINDS.map((kind) => [kind, uint])) as Record<
    (typeof VSIX_MEMBER_KINDS)[number],
    typeof uint
  >,
);

const manifestSourceSchema = () =>
  z
    .strictObject({ path: z.string().min(1), bytes: uint.nullable() })
    .nullable();

export const vsixPackageSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  vsix_identity: z
    .strictObject({
      id: nullableText,
      version: nullableText,
      publisher: nullableText,
      target_platform: nullableText,
      display_name: nullableText,
      description: nullableText,
    })
    .nullable(),
  package_identity: z
    .strictObject({
      name: nullableText,
      publisher: nullableText,
      version: nullableText,
    })
    .nullable(),
  identity_disagreements: z.array(identityFieldSchema),
  engine: z.strictObject({
    vsixmanifest: nullableText,
    package_json: nullableText,
    disagreement: z.boolean(),
  }),
  target_platform: nullableText,
  entry_points: z.strictObject({
    main: entryPointSchema.nullable(),
    browser: entryPointSchema.nullable(),
  }),
  activation_events: z.array(activationEventSchema),
  contributes: z.strictObject({
    keys: z.array(contributeKeySchema),
    commands: z.array(contributeCommandSchema),
    commands_total: uint,
    commands_omitted: uint,
  }),
  extension_dependencies: declaredIdsSchema,
  extension_pack: declaredIdsSchema,
  extension_kind: z.array(z.string().min(1)),
  capabilities: z.strictObject({
    untrusted_workspaces: workspaceCapabilitySchema,
    virtual_workspaces: workspaceCapabilitySchema,
  }),
  enabled_api_proposals: z.array(z.string().min(1)),
  assets: z.array(assetSchema),
  signatures: z.strictObject({
    p7s: z.boolean(),
    manifest: z.boolean(),
  }),
  contents: z.array(contentSchema),
  member_kind_counts: memberKindCountsSchema,
  interesting_members: z.array(interestingMemberSchema),
  duplicate_paths: z.array(z.string().min(1)),
  vsixmanifest: manifestSourceSchema(),
  package_json: manifestSourceSchema(),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    entries: uint,
    examined_manifest_bytes: uint,
  }),
  limitations: z.array(z.string().min(1)).min(1),
});

export type VsixPackage = z.infer<typeof vsixPackageSchema>;
export type InspectVsixPackageInput = z.infer<
  typeof inspectVsixPackageInputSchema
>;
