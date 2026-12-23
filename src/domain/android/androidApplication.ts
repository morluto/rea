import { isJavaScriptApplicationFormat } from "../javascript/javascriptApplicationFormats.js";
import { bridgeCandidateCoverageSchema } from "../bridgeCandidateProjection.js";
import { z } from "zod";
import type { AnalysisInputError } from "../analysisErrorCore.js";

import type { ParsedInventorySet } from "../artifactInventoryEvidence.js";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import {
  nativeRuntimeBridgeBasis,
  nativeRuntimeConvention,
} from "../nativeConvention.js";
import {
  projectedBridgeCandidateSchema,
  invalidInventoryRootFormat,
  projectedComponentSchema,
  projectedInventoryEntries,
  projectManagedNativeCandidates,
  projectionCoverage,
  projectionCoverageSchema,
  projectionEvidenceIdSchema,
  unavailableComponentSchema,
} from "../mobileApplicationGraphProjection.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import { ok, type Result } from "../result.js";
import { isV1SignatureMetadataName } from "../apkSignature/apkV1MetadataName.js";

import { apkNativeLibraryAbiDirectory } from "./apkNativeLibraryPath.js";

const nativeLibraryComponentSchema = projectedComponentSchema.extend({
  abi_directory: z
    .string()
    .min(1)
    .nullable()
    .describe(
      "ABI directory from the root lib/<abi>/<name>.so path, when present",
    ),
});

export const androidApplicationProjectionResultSchema = z.strictObject({
  projection_id: prefixedDigestSchema("adp"),
  root_sha256: digestSchema,
  root_format: z.literal("apk"),
  source_evidence_ids: z.array(projectionEvidenceIdSchema).min(1),
  components: z.strictObject({
    manifests: z.array(projectedComponentSchema),
    resources: z.array(projectedComponentSchema),
    dex: z.array(projectedComponentSchema),
    jvm_classes: z.array(projectedComponentSchema),
    native_libraries: z.array(nativeLibraryComponentSchema),
    javascript: z.array(projectedComponentSchema),
    signing: z.array(projectedComponentSchema),
  }),
  unavailable_components: z.array(unavailableComponentSchema),
  runtime_families: z.array(
    z.enum([
      "dalvik-art",
      "java-kotlin",
      "native",
      "javascript",
      "react-native",
      "flutter",
      "unity",
    ]),
  ),
  bridge_candidates: z.array(
    projectedBridgeCandidateSchema([
      "managed-and-native-content",
      "jni-library-convention",
      "react-native-convention",
      "flutter-convention",
      "unity-convention",
    ] as const),
  ),
  bridge_candidate_coverage: bridgeCandidateCoverageSchema,
  coverage: projectionCoverageSchema,
  limitations: z.array(z.string()),
});

export type AndroidApplicationProjectionResult = z.infer<
  typeof androidApplicationProjectionResultSchema
>;
type Component = z.infer<typeof projectedComponentSchema>;

export const projectAndroidInventory = (
  source: ParsedInventorySet,
): Result<AndroidApplicationProjectionResult, AnalysisInputError> => {
  const { evidence, inventory } = source;
  if (inventory.manifest.root_format !== "apk")
    return invalidInventoryRootFormat(
      "project_android_application_graph",
      `Android application projection requires APK inventory Evidence; the inventory root format is ${inventory.manifest.root_format}. APK is chosen for a ZIP archive whose name ends in .apk.`,
    );
  const { entries, fileComponents, unresolved } =
    projectedInventoryEntries(inventory);
  const unavailable = entries.flatMap(({ unavailable }) =>
    unavailable === undefined ? [] : [unavailable],
  );
  const abiDirectories = new Map<Component, string>();
  for (const entry of entries) {
    if (entry.component === undefined) continue;
    const directory = apkNativeLibraryAbiDirectory(
      entry.sourcePath ?? entry.path,
    );
    if (directory !== null) abiDirectories.set(entry.component, directory);
  }
  const { components, runtimeFamilies } = classify(
    fileComponents,
    abiDirectories,
  );
  const bridgeProjection = projectManagedNativeCandidates(
    [...components.dex, ...components.jvm_classes],
    components.native_libraries,
    bridgeBasis,
  );
  const { coverage, sourceLimitations, bridgeLimitations } = projectionCoverage(
    inventory,
    bridgeProjection.coverage,
    unavailable.length,
  );
  const limitations = [
    ...unresolved,
    ...inventory.limitations,
    ...sourceLimitations,
    "Manifest, resource, signing, and bytecode semantics require a dedicated Android provider; this projection reports exact inventory paths and hashes only.",
    "Runtime families are inferred from inventory formats and paths; filename suffixes do not establish valid DEX or JVM class bytes.",
    "Bridge candidates are path-based hypotheses, not decoded JNI declarations or observed runtime calls.",
    "A bridge basis is inferred from the native path and is repeated for every managed component.",
    "ZIP inventory cannot see the APK Signing Block, so an empty signing array does not mean the APK is unsigned.",
    ...(entries.some(
      ({ path, kind }) =>
        path === "AndroidManifest.xml" && (kind === "file" || kind === "slice"),
    )
      ? []
      : [
          "No root AndroidManifest.xml occurrence was observed. The APK family comes from the .apk suffix of a ZIP archive, so these bytes may not be an APK.",
        ]),
    ...bridgeLimitations,
    ...(unavailable.length > 0
      ? [
          "Some inventoried occurrences have no authenticated content identity. Their paths and limitations are retained in unavailable_components; component absence is unknown.",
        ]
      : []),
  ];
  const withoutId = {
    root_sha256: inventory.manifest.root_sha256,
    root_format: "apk" as const,
    source_evidence_ids: evidence
      .map(({ evidence_id: id }) => id)
      .sort(compareUnicodeCodePoints),
    components,
    unavailable_components: unavailable,
    runtime_families: runtimeFamilies,
    bridge_candidates: bridgeProjection.candidates,
    bridge_candidate_coverage: bridgeProjection.coverage,
    coverage,
    limitations,
  };
  return ok(
    androidApplicationProjectionResultSchema.parse({
      ...withoutId,
      projection_id: `adp_${digestCanonicalValue(withoutId, "Android application projection")}`,
    }),
  );
};

const ANDROID_MANIFEST_RE = /(?:^|\/)AndroidManifest\.xml$/u;
const ANDROID_RESOURCES_RE = /(?:^|\/)resources\.arsc$/u;
const ANDROID_DEX_RE = /(?:^|\/)[^/]+\.dex$/iu;
const ANDROID_JVM_CLASS_RE = /(?:^|\/)[^/]+\.class$/iu;
const ANDROID_NATIVE_LIB_RE = /(?:^|\/)lib\/[^/]+\/[^/]+\.so$/iu;

const classify = (
  all: readonly Component[],
  abiDirectories: ReadonlyMap<Component, string>,
) => {
  const manifests: Component[] = [];
  const resources: Component[] = [];
  const dex: Component[] = [];
  const jvm_classes: Component[] = [];
  const native_libraries: z.infer<typeof nativeLibraryComponentSchema>[] = [];
  const javascript: Component[] = [];
  const signing: Component[] = [];
  const families = new Set<
    AndroidApplicationProjectionResult["runtime_families"][number]
  >();
  for (const component of all) {
    const { path, format } = component;
    if (ANDROID_MANIFEST_RE.test(path)) manifests.push(component);
    if (ANDROID_RESOURCES_RE.test(path)) resources.push(component);
    if (format === "jvm-class" || ANDROID_JVM_CLASS_RE.test(path))
      jvm_classes.push(component);
    else if (ANDROID_DEX_RE.test(path)) dex.push(component);
    if (format === "elf" || ANDROID_NATIVE_LIB_RE.test(path)) {
      native_libraries.push({
        ...component,
        abi_directory: abiDirectories.get(component) ?? null,
      });
      if (format === "elf") families.add("native");
      const convention = nativeRuntimeConvention(path);
      if (convention !== null) families.add(convention);
    }
    if (isJavaScriptApplicationFormat(format)) javascript.push(component);
    if (isV1SignatureMetadataName(path)) signing.push(component);
  }
  if (dex.length > 0) families.add("dalvik-art");
  if (jvm_classes.length > 0) families.add("java-kotlin");
  if (javascript.length > 0) families.add("javascript");
  return {
    components: {
      manifests,
      resources,
      dex,
      jvm_classes,
      native_libraries,
      javascript,
      signing,
    },
    runtimeFamilies: [...families].sort(compareUnicodeCodePoints),
  };
};

const bridgeBasis = (
  path: string,
): AndroidApplicationProjectionResult["bridge_candidates"][number]["basis"] => {
  const convention = nativeRuntimeBridgeBasis(path);
  if (convention !== null) return convention;
  if (/(?:^|\/)lib\/[^/]+\/lib[^/]+\.so$/iu.test(path))
    return "jni-library-convention";
  return "managed-and-native-content";
};
