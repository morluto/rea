import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
} from "../parameterBudget.js";
import { z } from "zod";

import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { coverageStatusSchema } from "../coverage.js";

export const NUGET_NUPKG_FORMAT = "nuget-nupkg";

const uint = z.number().int().min(0).max(0xffffffff);

export const MAX_INSPECT_NUGET_NUPKG_FILE_BYTES = 536870912;
export const MAX_INSPECT_NUGET_NUPKG_ENTRIES = 65536;
export const MAX_INSPECT_NUGET_NUPKG_NUSPEC_BYTES = 16 * 1024 * 1024;

export const NUGET_NUPKG_BUDGETS = {
  max_file_bytes: {
    unit: "bytes",
    minimum: 16,
    maximum: MAX_INSPECT_NUGET_NUPKG_FILE_BYTES,
    default_value: 256 * 1024 * 1024,
  },
  max_entries: {
    unit: "count",
    minimum: 1,
    maximum: MAX_INSPECT_NUGET_NUPKG_ENTRIES,
    default_value: 4096,
  },
  max_nuspec_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: MAX_INSPECT_NUGET_NUPKG_NUSPEC_BYTES,
    default_value: 1024 * 1024,
  },
} as const;
export type NugetNupkgBudget = keyof typeof NUGET_NUPKG_BUDGETS;

export const nugetNupkgBudgetLimit =
  parameterBudgetLimitFor<NugetNupkgBudget>(NUGET_NUPKG_BUDGETS);

const NUGET_NUPKG_FOLDER_ROLES = [
  "lib",
  "ref",
  "runtimes",
  "native",
  "analyzers",
  "build",
  "buildTransitive",
  "buildMultiTargeting",
  "content",
  "contentFiles",
  "tools",
] as const;

export const NUGET_NUPKG_ENTRY_ROLES = [
  ...NUGET_NUPKG_FOLDER_ROLES,
  "nuspec",
  "opc",
  "unknown",
] as const;
export type NugetNupkgEntryRole = (typeof NUGET_NUPKG_ENTRY_ROLES)[number];

const FOLDER_ROLES: ReadonlyMap<string, NugetNupkgEntryRole> = new Map(
  NUGET_NUPKG_FOLDER_ROLES.map((role) => [role.toLowerCase(), role] as const),
);

/** Logical ZIP path with unified separators and without a leading `./`. */
export const nugetNupkgLogicalPath = (name: string): string =>
  name.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");

/** Folder convention for one ZIP member name; unknown when no convention matches. */
export const nugetNupkgEntryRole = (name: string): NugetNupkgEntryRole => {
  const logical = nugetNupkgLogicalPath(name);
  const lower = logical.toLowerCase();
  if (
    lower === "[content_types].xml" ||
    lower.startsWith("_rels/") ||
    lower.startsWith("package/") ||
    lower.endsWith(".rels")
  )
    return "opc";
  const slash = lower.indexOf("/");
  if (slash === -1) return lower.endsWith(".nuspec") ? "nuspec" : "unknown";
  return FOLDER_ROLES.get(lower.slice(0, slash)) ?? "unknown";
};

export const inspectNugetNupkgInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a NuGet .nupkg package",
  ),
  max_file_bytes: parameterBudgetSchema(
    NUGET_NUPKG_BUDGETS.max_file_bytes,
  ).describe(
    `Maximum stable artifact bytes to read (default ${String(NUGET_NUPKG_BUDGETS.max_file_bytes.default_value)})`,
  ),
  max_entries: parameterBudgetSchema(NUGET_NUPKG_BUDGETS.max_entries).describe(
    "Maximum ZIP entries to inventory; exceeding the budget fails without partial success",
  ),
  max_nuspec_bytes: parameterBudgetSchema(
    NUGET_NUPKG_BUDGETS.max_nuspec_bytes,
  ).describe(
    "Maximum expanded bytes to decode for the .nuspec and the OPC _rels/.rels member; exceeding the budget fails without partial success",
  ),
});

const nullableText = z.string().min(1).nullable();

const dependencySchema = z.strictObject({
  id: nullableText,
  version: nullableText,
  include: nullableText,
  exclude: nullableText,
});

const dependencyGroupSchema = z.strictObject({
  target_framework: nullableText,
  dependencies: z.array(dependencySchema),
});

const contentSchema = z.strictObject({
  name: z.string().min(1),
  path: z.string().min(1),
  uncompressed_size: z.number().int().nonnegative().nullable(),
  compressed_size: z.number().int().nonnegative().nullable(),
  role: z.enum(NUGET_NUPKG_ENTRY_ROLES),
  encrypted: z.boolean(),
});

export const nugetNupkgSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  identity: z
    .strictObject({
      id: nullableText,
      version: nullableText,
      authors: nullableText,
      description: nullableText,
      development_dependency: z.boolean().nullable(),
    })
    .nullable(),
  license: z
    .strictObject({
      type: z.enum(["expression", "file"]).nullable(),
      value: nullableText,
    })
    .nullable(),
  repository: z
    .strictObject({
      type: nullableText,
      url: nullableText,
      url_credentials_redacted: z.boolean(),
      commit: nullableText,
      branch: nullableText,
    })
    .nullable(),
  dependency_groups: z.array(dependencyGroupSchema),
  contents: z.array(contentSchema),
  nuspec: z
    .strictObject({
      path: z.string().min(1),
      bytes: uint
        .nullable()
        .describe(
          "Decoded manifest bytes; null when the member was not extracted",
        ),
      source: z.enum(["opc-relationship", "root-nuspec"]),
    })
    .nullable(),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    entries: uint,
    examined_nuspec_bytes: uint,
  }),
  limitations: z.array(z.string().min(1)).min(1),
});

export type NugetNupkg = z.infer<typeof nugetNupkgSchema>;
export type InspectNugetNupkgInput = z.infer<
  typeof inspectNugetNupkgInputSchema
>;
