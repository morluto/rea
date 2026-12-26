import { z } from "zod";

import type { appleBundleSchema } from "./appleBundleAnatomy.js";
import { findWithinRoot } from "./appleBundleAnatomy.js";
import { groupByNonNullKey } from "../appendToMapList.js";
import { digestSchema } from "../digests.js";
import { parentPath } from "../inventoryParentPath.js";
import { jsonValueSchema } from "../jsonValue.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
} from "../parameterBudget.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import {
  PRIVACY_RULE_SOURCES,
  type PrivacyManifestFacts,
} from "./privacyManifestValidation.js";
import {
  PRIVACY_VALUE_SETS,
  REQUIRED_REASON_CATEGORIES,
  type RequiredReasonCategory,
  type RequiredReasonSymbol,
} from "./privacyValueSets.js";

export const PRIVACY_MANIFEST_NAME = "PrivacyInfo.xcprivacy";

const MIB = 1024 * 1024;

export const PRIVACY_MANIFEST_BUDGETS = {
  max_entries: {
    unit: "count",
    minimum: 1,
    maximum: 1_048_576,
    default_value: 65_536,
  },
  max_total_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: 16 * 1024 * MIB,
    default_value: 4 * 1024 * MIB,
  },
  max_manifest_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: 16 * MIB,
    default_value: MIB,
  },
  max_executable_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: 1024 * MIB,
    default_value: 512 * MIB,
  },
} as const;
export type PrivacyManifestBudget = keyof typeof PRIVACY_MANIFEST_BUDGETS;

export const privacyManifestBudgetLimit =
  parameterBudgetLimitFor<PrivacyManifestBudget>(PRIVACY_MANIFEST_BUDGETS);

export const inspectPrivacyManifestsInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path of an .app directory, an IPA, or a ZIP that holds an app",
  ),
  max_entries: parameterBudgetSchema(
    PRIVACY_MANIFEST_BUDGETS.max_entries,
  ).describe("Limit for files and directories in the app"),
  max_total_bytes: parameterBudgetSchema(
    PRIVACY_MANIFEST_BUDGETS.max_total_bytes,
  ).describe("Limit for all file content read from the app"),
  max_manifest_bytes: parameterBudgetSchema(
    PRIVACY_MANIFEST_BUDGETS.max_manifest_bytes,
  ).describe("Size limit for one privacy manifest"),
  max_executable_bytes: parameterBudgetSchema(
    PRIVACY_MANIFEST_BUDGETS.max_executable_bytes,
  ).describe(
    "Size limit for one executable or library, which is held in memory",
  ),
});
export type InspectPrivacyManifestsInput = z.infer<
  typeof inspectPrivacyManifestsInputSchema
>;

const categorySchema = z.enum(REQUIRED_REASON_CATEGORIES);

const manifestSchema = z.strictObject({
  path: z.string(),
  sha256: digestSchema.nullable(),
  attribution: z.enum(["bundle", "resource-bundle", "unattributed"]),
  status: z.enum(["valid", "invalid", "unreadable"]),
  reason: z.string().nullable(),
  tracking: z.boolean().nullable(),
  tracking_domains: z.array(z.string()),
  collected_data_types: z.array(z.string()),
  accessed_apis: z.array(
    z.strictObject({
      key_path: z.string(),
      category: categorySchema,
      reasons: z.array(z.string()),
    }),
  ),
  findings: z.array(
    z.strictObject({
      key_path: z.string(),
      value: jsonValueSchema,
      rule: z.string(),
      source: z.enum(PRIVACY_RULE_SOURCES),
    }),
  ),
});
type ReportedManifest = z.infer<typeof manifestSchema>;

const importSchema = z.strictObject({
  image: z.string(),
  architectures: z.array(z.string()),
  symbols: z.array(z.string()),
  categories: z.array(categorySchema),
  status: z.enum([
    "declared",
    "missing",
    "category_ambiguous",
    "not_established",
  ]),
  declared_by: z.array(z.string()),
  declared_in_resource_bundles: z.array(z.string()),
});
type ReportedImport = z.infer<typeof importSchema>;

const bundleSchema = z.strictObject({
  path: z.string(),
  role: z.string(),
  platforms: z.array(z.string()),
  applicability: z.enum(["required", "not_required", "unknown"]),
  expected_manifest: z.string().nullable(),
  manifest: z.enum(["present", "absent", "unknown"]),
  imports: z.array(importSchema),
  declared_without_import: z.array(categorySchema),
});
type ReportedBundle = z.infer<typeof bundleSchema>;

export const privacyManifestReportSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256: digestSchema,
    format: z.enum(["directory", "ipa", "zip"]),
  }),
  value_sets: z.strictObject({ source: z.string(), retrieved: z.string() }),
  summary: z.strictObject({
    manifests: z.int().nonnegative(),
    invalid_manifests: z.int().nonnegative(),
    missing_declarations: z.int().nonnegative(),
  }),
  bundles: z.array(bundleSchema),
  manifests: z.array(manifestSchema),
  unread_images: z.array(
    z.strictObject({
      path: z.string(),
      architecture: z.string().nullable(),
      reason: z.string(),
    }),
  ),
  limitations: z.array(z.string()),
});
export type PrivacyManifestReport = z.infer<typeof privacyManifestReportSchema>;

export interface PrivacyImageSlice {
  readonly architecture: string;
  readonly platforms: readonly string[];
  readonly symbols: ReadonlyMap<string, RequiredReasonSymbol>;
  readonly issue: string | null;
}

export type PrivacyImage = {
  readonly path: string;
} & (
  | { readonly slices: readonly PrivacyImageSlice[] }
  | { readonly issue: string }
);

export type PrivacyManifestContent =
  | {
      readonly facts: PrivacyManifestFacts;
      readonly limitations: readonly string[];
      readonly ambiguous: boolean;
    }
  | { readonly issue: string };

export type PrivacyManifestFile = {
  readonly path: string;
  readonly sha256: string | null;
} & PrivacyManifestContent;

type AnatomyBundle = z.infer<typeof appleBundleSchema>;

export interface PrivacyInputs {
  readonly artifact: PrivacyManifestReport["artifact"];
  readonly bundles: readonly AnatomyBundle[];
  readonly paths: ReadonlySet<string>;
  readonly symlinks: ReadonlyMap<string, string | null>;
  readonly manifests: readonly PrivacyManifestFile[];
  readonly images: readonly PrivacyImage[];
  readonly complete: boolean;
  readonly limitations: readonly string[];
}

const REQUIRED_PLATFORMS: ReadonlySet<string> = new Set([
  "IOS",
  "IOSSIMULATOR",
  "TVOS",
  "TVOSSIMULATOR",
  "WATCHOS",
  "WATCHOSSIMULATOR",
  "VISIONOS",
  "VISIONOSSIMULATOR",
]);

const LIMITATIONS = {
  imports:
    "Imports come from each image's symbol table. Lookups through dlsym, inline system calls and Objective-C or Swift calls without their own symbol are not seen.",
  linked:
    "Code from a statically linked SDK is part of the executable that contains it, so an import cannot be traced to the SDK.",
  reference:
    "A not_established row is a reference to a name that Apple lists as Objective-C or Swift API, or an import whose manifest could not be read or declares a key more than once. It does not show a missing declaration.",
  noImport:
    "declared_without_import is not an error: the APIs of UserDefaults and ActiveKeyboards, and some of the other categories, leave no C import.",
  macos:
    "Apple requires reasons on iOS, iPadOS, tvOS, visionOS and watchOS only, so the import results of a macOS bundle are informational.",
  resourceBundles:
    "declared_in_resource_bundles names manifests that SDKs ship in resource bundles. Apple asks for the declaration in the bundle that contains the executable.",
  outside:
    "Some Mach-O files are not inside any bundle of the app, so they were not compared with a manifest.",
  values:
    "Apple updates its lists. A value that is not in the documented set was not in it on the value_sets date.",
} as const;

const CODELESS_ROLES: ReadonlySet<string> = new Set([
  "resource-bundle",
  "bundle",
  "plug-in",
]);

const joined = (...parts: readonly string[]): string =>
  parts.filter((part) => part !== "" && part !== ".").join("/");

const expectedManifest = (
  { path, layout }: AnatomyBundle,
  { paths, symlinks }: PrivacyInputs,
): string | null => {
  if (layout === "shallow") return joined(path, PRIVACY_MANIFEST_NAME);
  if (layout === "macos-deep")
    return joined(path, "Contents", "Resources", PRIVACY_MANIFEST_NAME);
  const versions = joined(path, "Versions");
  const current = symlinks.get(`${versions}/Current`);
  const names = new Set<string>();
  for (const candidate of paths)
    if (candidate.startsWith(`${versions}/`)) {
      const name = candidate.slice(versions.length + 1).split("/")[0];
      if (name !== undefined && name !== "Current") names.add(name);
    }
  const [only, ...others] = names;
  const version =
    current !== undefined && current !== null && names.has(current)
      ? current
      : others.length === 0
        ? only
        : undefined;
  return version === undefined
    ? null
    : joined(versions, version, "Resources", PRIVACY_MANIFEST_NAME);
};

const lacksPlatform = (image: PrivacyImage): boolean =>
  !("slices" in image) ||
  image.slices.some(({ platforms }) => platforms.length === 0);

const applicability = (
  platforms: readonly string[],
  images: readonly PrivacyImage[],
): ReportedBundle["applicability"] => {
  if (platforms.length === 0 || images.some(lacksPlatform)) return "unknown";
  if (platforms.every((platform) => REQUIRED_PLATFORMS.has(platform)))
    return "required";
  return platforms.every((platform) => platform === "MACOS")
    ? "not_required"
    : "unknown";
};

interface ImportRow {
  readonly image: string;
  readonly architectures: string[];
  readonly symbols: string[];
  readonly categories: RequiredReasonCategory[];
  readonly basis: RequiredReasonSymbol["basis"];
}

const importRows = (images: readonly PrivacyImage[]): ImportRow[] => {
  const rows = new Map<string, ImportRow>();
  for (const image of images) {
    if (!("slices" in image)) continue;
    for (const { architecture, symbols } of image.slices) {
      const groups = new Map<string, [string[], RequiredReasonSymbol]>();
      for (const [name, symbol] of symbols) {
        const key = `${symbol.basis} ${symbol.categories.join(" ")}`;
        const group = groups.get(key) ?? [[], symbol];
        group[0].push(name);
        groups.set(key, group);
      }
      for (const [key, [names, { basis, categories }]] of groups) {
        const sorted = names.sort();
        const id = compositeKey([image.path, key, sorted]);
        const row = rows.get(id);
        if (row === undefined)
          rows.set(id, {
            image: image.path,
            architectures: [architecture],
            symbols: sorted,
            categories: [...categories],
            basis,
          });
        else row.architectures.push(architecture);
      }
    }
  }
  return [...rows.values()];
};

const importStatus = (
  basis: RequiredReasonSymbol["basis"],
  categories: readonly RequiredReasonCategory[],
  declared: ReadonlySet<RequiredReasonCategory>,
  manifestReliable: boolean,
): ReportedImport["status"] => {
  if (basis === "reference" || !manifestReliable) return "not_established";
  const matching = categories.filter((category) => declared.has(category));
  if (matching.length === categories.length) return "declared";
  return matching.length === 0 ? "missing" : "category_ambiguous";
};

const reportedManifest = (
  file: PrivacyManifestFile,
  attribution: ReportedManifest["attribution"],
): ReportedManifest => ({
  path: file.path,
  sha256: file.sha256,
  attribution,
  ...("facts" in file
    ? {
        status: file.facts.findings.length === 0 ? "valid" : "invalid",
        reason: null,
        ...file.facts,
      }
    : {
        status: "unreadable",
        reason: file.issue,
        tracking: null,
        tracking_domains: [],
        collected_data_types: [],
        accessed_apis: [],
        findings: [],
      }),
});

interface ManifestEvidence {
  readonly complete: boolean;
  readonly ambiguousManifests: ReadonlySet<string>;
}

const reportedBundle = (
  { path, role }: AnatomyBundle,
  location: string | null,
  images: readonly PrivacyImage[],
  manifests: readonly ReportedManifest[],
  resourceManifests: readonly ReportedManifest[],
  { complete, ambiguousManifests }: ManifestEvidence,
): ReportedBundle => {
  const platforms = [
    ...new Set(
      images.flatMap((image) =>
        "slices" in image
          ? image.slices.flatMap((slice) => slice.platforms)
          : [],
      ),
    ),
  ].sort();
  const manifest = manifests.find((candidate) => candidate.path === location);
  const presence =
    manifest === undefined
      ? location !== null && complete
        ? "absent"
        : "unknown"
      : manifest.status === "unreadable"
        ? "unknown"
        : "present";
  const reliable =
    presence !== "unknown" &&
    (location === null || !ambiguousManifests.has(location));
  const declarations = manifest?.accessed_apis ?? [];
  const declared = new Set(declarations.map(({ category }) => category));
  const rows = importRows(images);
  return {
    path,
    role,
    platforms,
    applicability: applicability(platforms, images),
    expected_manifest: location,
    manifest: presence,
    imports: rows.map(({ basis, ...row }) => ({
      ...row,
      status: importStatus(basis, row.categories, declared, reliable),
      declared_by: declarations
        .filter(({ category }) => row.categories.includes(category))
        .map(({ key_path }) => key_path),
      declared_in_resource_bundles: resourceManifests
        .filter(({ accessed_apis }) =>
          accessed_apis.some(({ category }) =>
            row.categories.includes(category),
          ),
        )
        .map((candidate) => candidate.path),
    })),
    declared_without_import: [...declared].filter(
      (category) =>
        !rows.some(({ categories }) => categories.includes(category)),
    ),
  };
};

const reportLimitations = (
  bundles: readonly ReportedBundle[],
  imagesOutsideBundles: boolean,
): string[] => {
  const imports = bundles.flatMap((bundle) => bundle.imports);
  return [
    LIMITATIONS.imports,
    LIMITATIONS.linked,
    LIMITATIONS.values,
    ...(imports.some(({ status }) => status === "not_established")
      ? [LIMITATIONS.reference]
      : []),
    ...(bundles.some((bundle) => bundle.declared_without_import.length > 0)
      ? [LIMITATIONS.noImport]
      : []),
    ...(imports.some((row) => row.declared_in_resource_bundles.length > 0)
      ? [LIMITATIONS.resourceBundles]
      : []),
    ...(bundles.some((bundle) => bundle.applicability === "not_required")
      ? [LIMITATIONS.macos]
      : []),
    ...(imagesOutsideBundles ? [LIMITATIONS.outside] : []),
  ];
};

export const assemblePrivacyManifestReport = (
  inputs: PrivacyInputs,
): PrivacyManifestReport => {
  const bundlePaths = new Set(inputs.bundles.map(({ path }) => path));
  const owner = (path: string): string | null =>
    findWithinRoot(parentPath(path), bundlePaths);
  const imagesOf = groupByNonNullKey(inputs.images, ({ path }) => owner(path));
  const isCode = ({ path, role }: AnatomyBundle): boolean =>
    imagesOf.has(path) || !CODELESS_ROLES.has(role);
  const expected = new Map(
    inputs.bundles.map((bundle) => [
      bundle.path,
      expectedManifest(bundle, inputs),
    ]),
  );
  const codeLocations = new Set(
    inputs.bundles.filter(isCode).map(({ path }) => expected.get(path)),
  );
  const resourceLocations = new Set(
    inputs.bundles
      .filter((bundle) => !isCode(bundle))
      .map(({ path }) => expected.get(path)),
  );
  const manifests = inputs.manifests.map((file) =>
    reportedManifest(
      file,
      codeLocations.has(file.path)
        ? "bundle"
        : resourceLocations.has(file.path)
          ? "resource-bundle"
          : "unattributed",
    ),
  );
  const codePaths = new Set(
    inputs.bundles.filter(isCode).map(({ path }) => path),
  );
  const resourceManifests = groupByNonNullKey(
    manifests.filter(({ attribution }) => attribution === "resource-bundle"),
    ({ path }) => findWithinRoot(parentPath(path), codePaths),
  );

  const ambiguousManifests = new Set(
    inputs.manifests.flatMap((file) =>
      "facts" in file && file.ambiguous ? [file.path] : [],
    ),
  );
  const bundles = inputs.bundles
    .filter(isCode)
    .map((bundle) =>
      reportedBundle(
        bundle,
        expected.get(bundle.path) ?? null,
        imagesOf.get(bundle.path) ?? [],
        manifests,
        resourceManifests.get(bundle.path) ?? [],
        { complete: inputs.complete, ambiguousManifests },
      ),
    );

  const unread = inputs.images.flatMap(
    (image): PrivacyManifestReport["unread_images"] =>
      "slices" in image
        ? image.slices.flatMap(({ architecture, issue }) =>
            issue === null
              ? []
              : [{ path: image.path, architecture, reason: issue }],
          )
        : [{ path: image.path, architecture: null, reason: image.issue }],
  );
  return {
    artifact: inputs.artifact,
    value_sets: { ...PRIVACY_VALUE_SETS },
    summary: {
      manifests: manifests.length,
      invalid_manifests: manifests.filter(({ status }) => status === "invalid")
        .length,
      missing_declarations: bundles
        .filter((bundle) => bundle.applicability === "required")
        .flatMap((bundle) => bundle.imports)
        .filter(({ status }) => status === "missing").length,
    },
    bundles,
    manifests,
    unread_images: unread,
    limitations: [
      ...reportLimitations(
        bundles,
        inputs.images.some(({ path }) => owner(path) === null),
      ),
      ...inputs.manifests.flatMap((file) =>
        "facts" in file
          ? file.limitations.map((limitation) => `${file.path}: ${limitation}`)
          : [],
      ),
      ...inputs.limitations,
    ],
  };
};
