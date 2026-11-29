import { requireOutputSchema } from "./toolOutputSchemaPrimitives.js";
import { z } from "zod";

import { artifactOccurrenceSchema } from "../domain/artifactGraph.js";

import type { ToolContract } from "./toolContractTypes.js";
import { artifactOutputSchemas } from "./toolOutputSchemaGroups.js";
import { artifactIntegrityPolicySchema } from "../domain/artifactIntegrityPolicy.js";
import { jsonValueSchema } from "../domain/jsonValue.js";
import { distinctItems } from "../domain/schemaConstraints.js";
import type { EffectAudit } from "./toolEffects.js";
import {
  toolContractMetadata,
  evidenceEffects,
  nativeEvidenceEffects,
  toolEffects,
} from "./toolEffects.js";
import { appleAssetCatalogInputSchema } from "../domain/apple/appleAssetCatalog.js";
import { dylibResolutionInputSchema } from "../domain/apple/dylibResolution.js";
import { keyedArchiveInputSchema } from "../domain/apple/keyedArchive.js";
import { absoluteLocalPathStringSchema } from "../domain/localPath.js";
import { analysisDetailSchema } from "./analysisDetail.js";
import { artifactInventoryInputSchema } from "./artifactInventoryInputSchema.js";
import { INSPECT_ARTIFACT_TOOL_CONTRACT } from "./inspectArtifactToolContract.js";

/** Omitted selection preserves complete extraction of the active reader. */
export const artifactExtractionInputSchema = z.strictObject({
  artifact_limits: artifactInventoryInputSchema.shape.artifact_limits,
  integrity_policy: artifactIntegrityPolicySchema,
  output_root: absoluteLocalPathStringSchema
    .exactOptional()
    .describe(
      "Absolute destination path on the REA host. It must not exist and its parent must exist. Omit to use a fresh temporary directory. Successful output persists after the call.",
    ),
  occurrence_ids: distinctItems(
    z.array(artifactOccurrenceSchema.shape.occurrence_id).min(1),
    "Occurrence IDs must be unique",
  )
    .exactOptional()
    .describe(
      "Exact regular-file or slice occurrence IDs from the current inventory. Omit to extract all regular entries exposed by the active reader. Directories, links, the root and members inside nested archives cannot be selected.",
    ),
  detail: analysisDetailSchema,
});

/**
 * Provider input after the adapter has supplied the optional destination;
 * delivery detail never reaches the provider.
 */
export const artifactExtractionExecutionSchema = artifactExtractionInputSchema
  .omit({ detail: true })
  .extend({
    output_root: artifactExtractionInputSchema.shape.output_root.unwrap(),
  });

const exampleInputSchema = z.record(z.string(), jsonValueSchema);
const examples: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  extract_artifact: {},
  decode_interface_builder: {},
  inspect_asset_catalog: { offset: 0, limit: 1000 },
  inspect_keyed_archive: { path: "Contents/Resources/Model.plist" },
  trace_dylib_resolution: {
    roots: ["Contents/MacOS/App"],
    architecture: "arm64",
  },
};

const artifact = <
  Name extends keyof typeof artifactOutputSchemas,
  Schema extends z.ZodType<Readonly<Record<string, unknown>>>,
>(
  name: Name,
  audit: EffectAudit,
  description: string,
  inputSchema: Schema,
  retainedSummary?: ToolContract["retainedSummary"],
) => {
  const outputSchema = requireOutputSchema(artifactOutputSchemas, name);
  return {
    name,
    ...toolContractMetadata(name, audit),
    description,
    kind: "artifact-provider",
    cli: true,
    requiresActiveTarget: true,
    ...(retainedSummary === undefined ? {} : { retainedSummary }),
    inputSchema,
    outputSchema,
    examples: [
      {
        title: `Example ${name.replaceAll("_", " ")} request`,
        input: exampleInputSchema.parse(examples[name] ?? {}),
      },
    ],
  } satisfies ToolContract<Name, Schema, typeof outputSchema>;
};

/** Artifact-graph inventory and safe extraction contracts. */
export const ARTIFACT_TOOL_CONTRACTS = [
  INSPECT_ARTIFACT_TOOL_CONTRACT,
  artifact(
    "extract_artifact",
    toolEffects({
      mutatesSession: true,
      writesFilesystem: true,
      launchesProcess: true,
      idempotent: false,
    }),
    "Write all or selected regular files from the active supported archive to an absent absolute output_root, or a fresh temporary directory if omitted. Use exact inventory occurrence_ids to select files. Returns IDs and actual output paths; successful files persist. A large extraction's written-file list is retained behind its summary, which inspect_analysis_view kind artifact-extraction pages by exact path, glob or artifact ID. Nested archives are copied, not recursively unpacked. Never overwrites; rejects traversal/symlink escapes and verifies cleanup. Full-input integrity checks still apply: mismatches fail unless record-and-continue retains explicitly untrusted contradictions. DMG extraction is unavailable; use a caller-managed read-only mount on macOS.",
    artifactExtractionInputSchema,
    { evidenceParameters: "omit-detail" },
  ),
  artifact(
    "decode_interface_builder",
    evidenceEffects,
    "Decode compiled storyboard and nib archives inside the active Apple app bundle, including keyed property lists and NIBArchive object tables, into a bounded object, hierarchy, and connection graph. This is static archive parsing; unrecognized archive classes and unresolved code handlers remain explicit unknowns. A full app graph is often several megabytes; detail summary retains it and returns documents with node, edge and coverage counts, then page rows, optionally one document's, with inspect_analysis_view kind interface-builder.",
    z.strictObject({
      max_documents: z.int().min(1).max(64).default(64),
      max_objects: z.int().min(1).max(20_000).default(20_000),
      max_connections: z.int().min(1).max(40_000).default(40_000),
      detail: analysisDetailSchema
        .unwrap()
        .optional()
        .describe(
          "Omitted or complete returns the complete decoded graph Evidence. summary retains that complete Evidence in this session and returns its inspect_analysis_view summary; use normalized_result.parent_evidence_id for interface-builder pages.",
        ),
    }),
    { evidenceParameters: "omit-detail" },
  ),
  artifact(
    "inspect_keyed_archive",
    evidenceEffects,
    "Inspect one Foundation keyed archive plist in the active app bundle, written by NSKeyedArchiver or a subclass archiver such as SceneKit's SCNKeyedArchiver, as original object-table nodes, class descriptors, named roots, and UID edges; the result names the declared archiver. Preserves shared and cyclic references without instantiating classes. The path is relative to the bundle; root selection and object pagination preserve original identities.",
    keyedArchiveInputSchema,
  ),
  artifact(
    "inspect_asset_catalog",
    nativeEvidenceEffects,
    "Inspect compiled Assets.car metadata in an active Apple app bundle. Returns stable paginated catalog and rendition records with raw assetutil metadata and catalog digests; rendition bytes are not extracted.",
    appleAssetCatalogInputSchema,
  ),
  artifact(
    "trace_dylib_resolution",
    evidenceEffects,
    "Trace how dyld would resolve each Mach-O dylib load for the active Mach-O, or for every executable in the active .app bundle (the main app, XPC services, extensions, login items, helpers). Expands @executable_path, @loader_path, and @rpath through each process's LC_RPATH stack in dependents-first load order, and reports every candidate path with its outcome, the resolved image and digest, weak, re-export, upward, and lazy-load flags, including LC_LAZY_LOAD_DYLIB_INFO linkedit payloads, and derived findings such as unresolved required loads or absent earlier @rpath candidates. Pure header parsing: nothing is executed, and absolute or system paths outside the analyzed root stay undetermined. Select roots or one architecture to narrow large bundles.",
    dylibResolutionInputSchema,
  ),
] as const satisfies readonly ToolContract[];

/** Provider operations; inventory remains an internal primitive of inspection. */
export const ARTIFACT_ANALYSIS_OPERATIONS = [
  "inventory_artifact",
  ...ARTIFACT_TOOL_CONTRACTS.map(({ name }) => name),
] as const;

/** Provider-level operations including the inventory primitive used internally. */
export type ArtifactAnalysisOperation =
  (typeof ARTIFACT_ANALYSIS_OPERATIONS)[number];
