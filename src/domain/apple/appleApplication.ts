import { isJavaScriptApplicationFormat } from "../javascript/javascriptApplicationFormats.js";
import { appendToMapList } from "../appendToMapList.js";
import { evidenceSubjectDisplay } from "../evidence.js";
import { z } from "zod";
import type { AnalysisInputError } from "../analysisErrorCore.js";
import { isMachOFormat } from "../binaryTargetTypes.js";

import {
  anatomyNameIs,
  anatomyTailMatches,
  appleBundleSchema,
  findWithinRoot,
  projectAppleBundleAnatomy,
  isPrivilegedHelperPath,
  isSidecar,
  isWithinAnyRoot,
  platformsOf,
} from "./appleBundleAnatomy.js";
import {
  appleBundlePlacementSchema,
  projectAppleBundlePlacement,
} from "./appleBundlePlacement.js";
import {
  isSwiftRuntimeLibrary,
  nativeRuntimeBridgeBasis,
  nativeRuntimeConvention,
} from "../nativeConvention.js";
import {
  hasCompleteInventoryCoverage,
  type ParsedInventorySet,
} from "../artifactInventoryEvidence.js";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import {
  bridgeCandidateCoverageSchema,
  projectCartesianCandidates,
} from "../bridgeCandidateProjection.js";
import {
  applicationInventoryProjectionInputSchema,
  invalidInventoryRootFormat,
  projectedComponentSchema,
  projectionCoverage,
  projectionCoverageSchema,
  projectionEvidenceIdSchema,
  projectionPathSchema,
  projectedInventoryEntries,
  unavailableComponentSchema,
  type ProjectedInventoryEntry,
} from "../mobileApplicationGraphProjection.js";
import { uniqueSortedBy } from "../canonicalOrdering.js";
import { compareUnicodeCodePoints as compare } from "../unicodeCodePointOrder.js";
import { ok, type Result } from "../result.js";
import {
  appleRelationshipLimitations,
  appleRelationshipSchema,
  appleRelationships,
} from "./appleRelationships.js";
import {
  APPLE_DECLARATION_BUDGET,
  type AppleDeclarations,
} from "./appleDeclarations.js";
import { requirePresence } from "../schemaConstraints.js";

const RELATIONSHIPS_NOT_READ =
  "Property lists were not read, so relationships is null. Pass artifact_path, the path of the inventoried application, to list its declared launchd jobs, Mach and XPC services, privileged helpers, login items and system extensions.";

const APPLE_ROOT_FORMATS = ["ipa", "directory", "zip", "dmg"] as const;

export const appleApplicationProjectionInputSchema = requirePresence(
  applicationInventoryProjectionInputSchema.extend({
    artifact_path: absoluteLocalPathStringSchema
      .describe(
        "Absolute path of the inventoried .app directory, IPA or ZIP; reads its property lists and helpers to fill relationships",
      )
      .exactOptional(),
    max_declaration_bytes: z
      .number()
      .int()
      .min(APPLE_DECLARATION_BUDGET.minimum)
      .max(APPLE_DECLARATION_BUDGET.maximum)
      .describe(
        "Maximum bytes read from one property list or helper (default 256 MiB); a larger file stays unknown. Needs artifact_path",
      )
      .exactOptional(),
    include_bundle_placement: z
      .boolean()
      .exactOptional()
      .describe(
        "Include static Apple bundle placement findings and per-rule coverage.",
      ),
  }),
  [
    {
      when: "max_declaration_bytes",
      requires: "artifact_path",
      message:
        "max_declaration_bytes bounds the files read from artifact_path.",
    },
  ],
);

export const appleApplicationProjectionResultSchema = z.strictObject({
  projection_id: prefixedDigestSchema("aap"),
  root_sha256: digestSchema,
  root_format: z.enum(APPLE_ROOT_FORMATS),
  platforms: z.array(z.enum(["ios", "macos"])),
  source_evidence_ids: z.array(projectionEvidenceIdSchema).min(1),
  application_roots: z.array(projectionPathSchema),
  bundles: z.array(appleBundleSchema),
  components: z.strictObject({
    bundle_metadata: z.array(projectedComponentSchema),
    executables: z.array(projectedComponentSchema),
    frameworks: z.array(projectedComponentSchema),
    native_libraries: z.array(projectedComponentSchema),
    javascript: z.array(projectedComponentSchema),
    signing: z.array(projectedComponentSchema),
    privileged_helpers: z.array(projectedComponentSchema),
    launchd_plists: z.array(
      projectedComponentSchema.extend({ domain: z.enum(["agent", "daemon"]) }),
    ),
    helpers: z.array(projectedComponentSchema),
  }),
  unavailable_components: z.array(unavailableComponentSchema),
  symlinks: z.array(projectionPathSchema),
  runtime_families: z.array(
    z.enum([
      "native",
      "swift-objective-c",
      "javascript",
      "react-native",
      "flutter",
      "unity",
    ]),
  ),
  relationships: z.array(appleRelationshipSchema).nullable(),
  bridge_candidates: z.array(
    z.strictObject({
      source_path: projectionPathSchema,
      native_path: projectionPathSchema,
      basis: z.enum([
        "javascript-and-native-content",
        "react-native-convention",
        "flutter-convention",
        "unity-convention",
      ]),
    }),
  ),
  bridge_candidate_coverage: bridgeCandidateCoverageSchema,
  bundle_placement: appleBundlePlacementSchema.exactOptional(),
  coverage: projectionCoverageSchema,
  limitations: z.array(z.string()),
});

export type AppleApplicationProjectionResult = z.infer<
  typeof appleApplicationProjectionResultSchema
>;

type Component = z.infer<typeof projectedComponentSchema>;
type RootFormat = (typeof APPLE_ROOT_FORMATS)[number];

export const projectAppleInventory = (
  source: ParsedInventorySet,
  includeBundlePlacement = false,
): Result<AppleApplicationProjectionResult, AnalysisInputError> => {
  const { evidence, inventory } = source;
  const format = inventory.manifest.root_format;
  const rootFormat = APPLE_ROOT_FORMATS.find(
    (candidate) => candidate === format,
  );
  if (rootFormat === undefined)
    return invalidInventoryRootFormat(
      "project_apple_application_graph",
      `Apple application projection requires IPA, directory, ZIP, or DMG inventory Evidence (got ${format})`,
    );
  const { entries, fileComponents, unresolved } =
    projectedInventoryEntries(inventory);
  const anatomy = projectAppleBundleAnatomy(
    entries,
    {
      name: evidenceSubjectDisplay(evidence[0] ?? {})?.name ?? "",
      format: rootFormat,
    },
    includeBundlePlacement,
  );
  const { roots, bundles } = anatomy;
  const { all, unattributed } = attributeComponents(
    fileComponents,
    roots,
    rootFormat,
  );
  const unavailable = attributeComponents(
    entries.flatMap(({ kind, unavailable }) =>
      (kind === "file" || kind === "slice") && unavailable !== undefined
        ? [unavailable]
        : [],
    ),
    roots,
    rootFormat,
  );
  const { families, ...components } = classify(entries, all, roots, bundles);
  const bridgeProjection = identifyBridgeCandidates(
    components.javascript,
    uniqueSortedBy(
      [...components.executables, ...components.native_libraries],
      (component) => component.path,
    ),
    roots,
  );
  const { coverage, sourceLimitations, bridgeLimitations } = projectionCoverage(
    inventory,
    bridgeProjection.coverage,
    unavailable.all.length,
  );
  const limitations = [
    ...unresolved,
    ...inventory.limitations,
    ...sourceLimitations,
    ...projectionLimitations({
      bridgeLimitations,
      roots,
      bundles,
      sidecars: entries.some(({ path }) => isSidecar(path)),
      symlinks: entries.some(({ kind }) => kind === "symlink"),
      unattributed: unattributed + unavailable.unattributed,
      unavailable: unavailable.all.length > 0,
    }),
  ];
  const withoutId = {
    root_sha256: inventory.manifest.root_sha256,
    root_format: rootFormat,
    platforms: platformsOf(bundles),
    source_evidence_ids: evidence
      .map(({ evidence_id: id }) => id)
      .sort(compare),
    application_roots: roots,
    bundles,
    components,
    unavailable_components: unavailable.all,
    symlinks: entries
      .filter(({ kind }) => kind === "symlink")
      .map(({ path }) => path)
      .sort(compare),
    runtime_families: families,
    relationships: null,
    bridge_candidates: bridgeProjection.candidates,
    bridge_candidate_coverage: bridgeProjection.coverage,
    ...(includeBundlePlacement
      ? {
          bundle_placement: projectAppleBundlePlacement(
            anatomy,
            hasCompleteInventoryCoverage(inventory, "container-entries"),
          ),
        }
      : {}),
    coverage,
    limitations,
  };
  return ok(
    appleApplicationProjectionResultSchema.parse({
      ...withoutId,
      projection_id: appleProjectionId(withoutId),
    }),
  );
};

export const withAppleRelationships = (
  { projection_id: _, ...projection }: AppleApplicationProjectionResult,
  { inventory }: ParsedInventorySet,
  declarations: AppleDeclarations,
): AppleApplicationProjectionResult => {
  const findings = appleRelationships({
    graph: projection,
    symlinks: new Set(projection.symlinks),
    files: new Set(
      inventory.occurrences.flatMap(
        ({ entry_kind: kind, logical_path: path }) =>
          kind === "file" ? [path] : [],
      ),
    ),
    inventoryComplete: hasCompleteInventoryCoverage(
      inventory,
      "container-entries",
    ),
    declarations,
  });
  const { complete, limitations } = appleRelationshipLimitations(findings);
  const withoutId = {
    ...projection,
    relationships: findings.relationships,
    coverage: {
      ...projection.coverage,
      ...(complete ? {} : { status: "partial" as const }),
    },
    limitations: [
      ...projection.limitations.filter(
        (limitation) => limitation !== RELATIONSHIPS_NOT_READ,
      ),
      ...limitations,
    ],
  };
  return appleApplicationProjectionResultSchema.parse({
    ...withoutId,
    projection_id: appleProjectionId(withoutId),
  });
};

export const appleProjectionId = (projection: unknown): string =>
  `aap_${digestCanonicalValue(projection, "Apple application projection")}`;

const attributeComponents = <Entry extends { readonly path: string }>(
  inventoried: readonly Entry[],
  roots: readonly string[],
  rootFormat: RootFormat,
): { readonly all: Entry[]; readonly unattributed: number } => {
  const visible = inventoried.filter(({ path }) => !isSidecar(path));
  if (rootFormat === "ipa") return { all: visible, unattributed: 0 };
  const rootSet = new Set(roots);
  const all = visible.filter(({ path }) => isWithinAnyRoot(path, rootSet));
  return { all, unattributed: visible.length - all.length };
};

const isNativeLibrary = (path: string): boolean =>
  /\.(?:dylib|so)$/iu.test(path);

const launchdDomain = (path: string): "agent" | "daemon" | undefined => {
  if (anatomyTailMatches(path, ["Contents", "Library", "LaunchAgents", "*"]))
    return "agent";
  if (anatomyTailMatches(path, ["Contents", "Library", "LaunchDaemons", "*"]))
    return "daemon";
  return undefined;
};

const classify = (
  entries: readonly ProjectedInventoryEntry[],
  all: readonly Component[],
  roots: readonly string[],
  bundles: readonly z.infer<typeof appleBundleSchema>[],
) => {
  const rootSet = new Set(roots);
  const frameworkRootSet = new Set(
    bundles.filter(({ role }) => role === "framework").map(({ path }) => path),
  );
  const withinApp = (path: string): boolean => isWithinAnyRoot(path, rootSet);
  const lastSegment = (path: string): string => {
    const slash = path.lastIndexOf("/");
    return slash < 0 ? path : path.slice(slash + 1);
  };
  const bundle_metadata: Component[] = [];
  const executables: Component[] = [];
  const frameworks: Component[] = [];
  const native_libraries: Component[] = [];
  const javascript: Component[] = [];
  const signing: Component[] = [];
  const families = new Set<
    AppleApplicationProjectionResult["runtime_families"][number]
  >();
  for (const component of all) {
    const { path, format } = component;
    const tail = lastSegment(path);
    const nativeLib = isNativeLibrary(path);
    if (anatomyNameIs(tail, "Info.plist")) bundle_metadata.push(component);
    if (isMachOFormat(format)) {
      families.add("native");
      if (!nativeLib || withinApp(path)) executables.push(component);
    } else if (isJavaScriptApplicationFormat(format)) {
      javascript.push(component);
      families.add("javascript");
    }
    if (isWithinAnyRoot(path, frameworkRootSet)) frameworks.push(component);
    if (nativeLib) native_libraries.push(component);
    if (!families.has("swift-objective-c") && isSwiftRuntimeLibrary(path))
      families.add("swift-objective-c");
    const convention = nativeRuntimeConvention(path);
    if (convention !== null) families.add(convention);
    if (
      anatomyTailMatches(path, ["_CodeSignature", "CodeResources"]) ||
      anatomyNameIs(tail, "embedded.mobileprovision") ||
      anatomyNameIs(tail, "embedded.provisionprofile")
    )
      signing.push(component);
  }
  const privileged_helpers: Component[] = [];
  const launchd_plists: (Component & { domain: "agent" | "daemon" })[] = [];
  const helpers: Component[] = [];
  for (const { path, kind, component } of entries) {
    if (
      kind !== "file" ||
      component === undefined ||
      isSidecar(path) ||
      !withinApp(path)
    )
      continue;
    if (isPrivilegedHelperPath(path)) privileged_helpers.push(component);
    if (path.endsWith(".plist")) {
      const domain = launchdDomain(path);
      if (domain !== undefined) launchd_plists.push({ ...component, domain });
    }
    if (anatomyTailMatches(path, ["Contents", "Helpers", "*"]))
      helpers.push(component);
  }
  return {
    bundle_metadata,
    executables,
    frameworks,
    native_libraries,
    javascript,
    signing,
    privileged_helpers,
    launchd_plists,
    helpers,
    families: [...families].sort(compare),
  };
};

const identifyBridgeCandidates = (
  scripts: readonly Component[],
  native: readonly Component[],
  roots: readonly string[],
) => {
  const rootSet = new Set(roots);
  const owner = (path: string): string | null => findWithinRoot(path, rootSet);
  const scriptGroups: { root: string | null; left: Component[] }[] = [];
  for (const script of scripts) {
    const root = owner(script.path);
    const last = scriptGroups.at(-1);
    if (last?.root === root) last.left.push(script);
    else scriptGroups.push({ root, left: [script] });
  }
  const nativeByRoot = new Map<string | null, Component[]>();
  for (const item of native)
    appendToMapList(nativeByRoot, owner(item.path), item);
  const groups = scriptGroups.map(({ root, left }) => ({
    left,
    right: nativeByRoot.get(root) ?? [],
  }));
  return projectCartesianCandidates({
    groups,
    createCandidate: (source_path, item) => ({
      source_path,
      native_path: item.path,
      basis:
        nativeRuntimeBridgeBasis(item.path) ?? "javascript-and-native-content",
    }),
  });
};

const projectionLimitations = (facts: {
  readonly bridgeLimitations: readonly string[];
  readonly roots: readonly string[];
  readonly bundles: readonly z.infer<typeof appleBundleSchema>[];
  readonly sidecars: boolean;
  readonly symlinks: boolean;
  readonly unattributed: number;
  readonly unavailable: boolean;
}): string[] => [
  ...(facts.roots.length === 0
    ? [
        "No application bundle (Payload/*.app or *.app/Contents) was present in the supplied inventory pages.",
      ]
    : []),
  ...(facts.bundles.some(
    ({ layout, info_plist_path: plist }) =>
      layout === "versioned-framework" && plist === null,
  )
    ? [
        "A versioned framework has several version directories or no Versions/*/Resources/Info.plist; the Info.plist that Versions/Current selects is unknown because symlink targets are not inventoried.",
      ]
    : []),
  ...(facts.symlinks
    ? [
        "Symlinks are reported by path only; their targets are not inventoried, so bundles are reported at their real paths.",
      ]
    : []),
  ...(facts.unattributed > 0
    ? [
        `${facts.unattributed} inventoried entries outside every application root are not attributed to the application.`,
      ]
    : []),
  ...(facts.sidecars
    ? [
        "AppleDouble sidecar entries (._* files and __MACOSX/) describe neighbouring files and are excluded from bundle roles.",
      ]
    : []),
  ...facts.bridgeLimitations,
  ...(facts.unavailable
    ? [
        "Some inventoried files have no authenticated content identity. Their paths and limitations are retained in unavailable_components; component absence is unknown.",
      ]
    : []),
  "Bundle roles follow path conventions. Read each info_plist_path with inspect_plist for CFBundleExecutable, identifiers and any CarPlay scene declaration; use inspect_signature for CarPlay entitlements.",
  ...(facts.bundles.some(({ layout }) => layout === "macos-deep")
    ? [RELATIONSHIPS_NOT_READ]
    : []),
  "Signatures are not read; use inspect_signature for signing claims.",
  "Runtime families are inferred from inventory formats and bounded framework path conventions, not observed runtime loading.",
  "Generic framework and dylib paths do not establish Swift or Objective-C; this inventory projection does not decode language metadata.",
  "Bridge candidates are path-based hypotheses, not observed runtime calls.",
  "A bridge basis is inferred from the native path and is repeated for every managed component.",
];
