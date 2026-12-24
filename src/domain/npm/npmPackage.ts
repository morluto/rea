import { z } from "zod";

import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { coverageStatusSchema } from "../coverage.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
} from "../parameterBudget.js";

export const NPM_PACKAGE_FORMAT = "npm-package";

const MIB = 1024 * 1024;

export const NPM_PACKAGE_BUDGETS = {
  max_file_bytes: {
    unit: "bytes",
    minimum: 16,
    maximum: 512 * MIB,
    default_value: 256 * MIB,
  },
  max_expanded_bytes: {
    unit: "bytes",
    minimum: 512,
    maximum: 0xffffffff,
    default_value: 1024 * MIB,
  },
  max_entries: {
    unit: "count",
    minimum: 1,
    maximum: 262_144,
    default_value: 65_536,
  },
  max_manifest_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: 16 * MIB,
    default_value: 4 * MIB,
  },
} as const;
export type NpmPackageBudget = keyof typeof NPM_PACKAGE_BUDGETS;

export const npmPackageBudgetLimit =
  parameterBudgetLimitFor<NpmPackageBudget>(NPM_PACKAGE_BUDGETS);

export const NPM_INSTALL_PHASES = [
  "preinstall",
  "install",
  "postinstall",
] as const;

export const NPM_DEPENDENCY_GROUPS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

export const NPM_DEPENDENCY_SOURCES = [
  "registry",
  "alias",
  "git",
  "url",
  "path",
  "other",
] as const;
export type NpmDependencySource = (typeof NPM_DEPENDENCY_SOURCES)[number];

export const inspectNpmPackageInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to an npm package tarball (.tgz)",
  ),
  max_file_bytes: parameterBudgetSchema(
    NPM_PACKAGE_BUDGETS.max_file_bytes,
  ).describe("Maximum stable artifact bytes to read (default 256 MiB)"),
  max_expanded_bytes: parameterBudgetSchema(
    NPM_PACKAGE_BUDGETS.max_expanded_bytes,
  ).describe(
    "Maximum bytes to decompress from the tarball; exceeding the budget fails without partial success",
  ),
  max_entries: parameterBudgetSchema(NPM_PACKAGE_BUDGETS.max_entries).describe(
    "Maximum tar entries to inventory; exceeding the budget fails without partial success",
  ),
  max_manifest_bytes: parameterBudgetSchema(
    NPM_PACKAGE_BUDGETS.max_manifest_bytes,
  ).describe(
    "Maximum total package.json bytes to decode. The package's own package.json must fit; bundled packages past the budget are skipped with partial coverage",
  ),
});

const uint = z.number().int().min(0).max(0xffffffff);
const count = z.number().int().nonnegative();
const text = z.string().min(1);

const npmInstallScriptSchema = z.strictObject({
  location: text.describe(
    '"." for this package, or the directory of a package bundled inside it',
  ),
  phase: z.enum(NPM_INSTALL_PHASES),
  command: text,
  source: z
    .enum(["package.json", "binding.gyp"])
    .describe(
      "binding.gyp when npm runs node-gyp because the file exists and no install or preinstall script is declared",
    ),
});
export type NpmInstallScript = z.infer<typeof npmInstallScriptSchema>;

export const npmDependencySchema = z.strictObject({
  group: z.enum(NPM_DEPENDENCY_GROUPS),
  name: z.string(),
  spec: z
    .string()
    .nullable()
    .describe(
      "Declared version or address; null when its user name or password could not be separated",
    ),
  credentials_redacted: z
    .literal(true)
    .exactOptional()
    .describe("Present when a user name or password was removed from spec"),
  source: z
    .enum(NPM_DEPENDENCY_SOURCES)
    .describe("Where the declared text points, judged from its spelling"),
});
export type NpmDependency = z.infer<typeof npmDependencySchema>;

export const npmPackageSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  install_scripts: z
    .array(npmInstallScriptSchema)
    .describe("Commands that npm is asked to run at install time, as text"),
  manifest: z
    .strictObject({
      source: z.strictObject({ name: text, bytes: uint }),
      name: text.nullable(),
      version: text.nullable(),
      bundle_dependencies: z.array(z.string()),
      dependencies: z.array(npmDependencySchema),
    })
    .nullable()
    .describe(
      "The package.json that npm installs; null when none could be read",
    ),
  contents: z
    .array(
      z.strictObject({
        name: text.describe("Tar entry name as stored"),
        path: text
          .nullable()
          .describe(
            "Path inside the installed package; null when npm does not extract the entry",
          ),
        bytes: count,
      }),
    )
    .describe(
      "File entries in archive order; directories and links are not listed",
    ),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    entries: count,
    examined_manifest_bytes: count,
    bundled_packages: count,
    bundled_packages_read: count,
  }),
  limitations: z.array(text).min(1),
});

export type NpmPackage = z.infer<typeof npmPackageSchema>;
export type InspectNpmPackageInput = z.infer<
  typeof inspectNpmPackageInputSchema
>;
