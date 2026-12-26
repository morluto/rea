import { artifactComparisonSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/artifactComparisonSummarySchema.js";
import { bundleComparisonSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/bundleComparisonSummarySchema.js";
import { artifactFamilyClusteringSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/artifactFamilyClusteringSummarySchema.js";
import { coverageStatusSchema } from "../domain/coverage.js";
import {
  discardedCheckpointEditsSchema,
  retainedDatabaseReceiptSchema,
} from "../domain/engineCloseReport.js";
import { procedureReferencesSchema } from "../domain/native/procedureReferences.js";
import {
  nativeAddressListSchema,
  nativeObservationSourceSchemas,
} from "../domain/native/nativeObservation.js";
import { overviewInventoryCoverageSchema } from "../domain/native/inventoryCoverage.js";
import { artifactInventorySummaryViewResultSchema } from "../domain/analysisView/summarySchemas/artifactInventorySummarySchema.js";
import { batchDecompileSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/batchDecompileSummarySchema.js";
import { interfaceBuilderSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/interfaceBuilderSummarySchema.js";
import { machoSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/machoSummarySchema.js";
import {
  managedArtifactSummaryViewResultSchema,
  managedMemberSummaryViewResultSchema,
} from "../domain/analysisView/summarySchemas/managedSummarySchemas.js";
import { nativeFeatureTraceSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/nativeFeatureTraceSummarySchema.js";
import { nativeFunctionMatchingSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/nativeFunctionMatchingSummarySchema.js";
import { nativeFunctionSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/nativeFunctionSummarySchema.js";
import { nativeInventorySummaryViewResultSchema } from "../domain/analysisView/summarySchemas/nativeInventorySummarySchema.js";
import { nativeLoadImageSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/nativeLoadImageSummarySchema.js";
import { nativeObservationSummaryViewResultSchemas } from "../domain/analysisView/summarySchemas/nativeObservationSummarySchemas.js";
import { nativeProcedureReferencesSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/nativeProcedureReferencesSummarySchema.js";
import { nativeByteReadSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/nativeByteReadSummarySchema.js";
import { procedurePseudocodeSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/procedurePseudocodeSummarySchema.js";
import { literalFeatureTraceSchema } from "../domain/native/literalFeatureTrace.js";
import { byteEntropyOutputSchema } from "./native/byteEntropyOutputSchema.js";
import { fileStringsOutputSchema } from "./native/fileStringsOutputSchema.js";
import { openBinaryOutputSchema } from "./openBinaryToolContract.js";
import { nativeFunctionMatchingSchema } from "../domain/native/functionMatching.js";
import { nativeByteReadSchema } from "../domain/native/nativeByteRead.js";
import { analysisDetailOutputSchemaOf } from "./analysisDetail.js";
import { batchDecompileResultSchema } from "../domain/native/batchDecompile.js";
import {
  functionDossierSchema,
  functionInstructionWindowSchema,
} from "../domain/native/functionDossier.js";
import {
  analysisBookmarkSchema,
  nativeInventoryRowsSchemas as nativeRows,
} from "../domain/native/nativeInventory.js";
import type { NativeInventoryOperation } from "../domain/native/nativeOperations.js";
import { z } from "zod";
import {
  evidenceBundleExportReceiptSchema,
  resetInvestigationReceiptSchema,
} from "../domain/investigationLifecycle.js";
import { jsonRecordSchema } from "../domain/jsonRecord.js";
import { byteSearchResultSchema } from "../domain/native/bytePattern.js";
import { byteSignatureResultSchema } from "../domain/native/byteSignature.js";
import { instructionSearchResultSchema } from "../domain/native/nativeInstructionSearch.js";
import {
  compactEvidenceBundleSummarySchema,
  compactEvidenceLinkInspectionSchema,
} from "../domain/compactEvidencePage.js";
import {
  evidenceBundleSummarySchema,
  evidenceLinkInspectionSchema,
  evidenceRecordSelectionSchema,
} from "../domain/evidenceRecordSummary.js";
import { liveBinaryTargetSummaryVariants } from "../domain/liveBinaryTargetSummary.js";
import { nativeFunctionAnnotationsSchema } from "../domain/native/nativeFunctionAnnotations.js";
import { nativeLoadImageSchema } from "../domain/native/nativeLoadImage.js";
import { nativeUiResultSchema } from "../domain/native/nativeUiObservation.js";
import { windowsProcessSamplingResultSchema } from "../domain/native/windowsProcessSampling.js";
import { nativeValueTraceSchema } from "../domain/native/nativeValueTrace.js";
import { bundleResourceRootSchema } from "../domain/apple/bundleResourceRoot.js";
import {
  nativeDataTypeDefinitionsSchema,
  nativeDataTypeSchema,
} from "../domain/native/nativeDataType.js";
import { nativeCallObservationResultSchema } from "../domain/native/nativeCallObservation.js";
import {
  nativeInstructionSchema,
  nativeCallTargetsSchema,
} from "../domain/native/nativeInstruction.js";
import { jsonValueSchema } from "../domain/jsonValue.js";
import { residualUnknownSchema } from "../domain/residualUnknown.js";
import { evidenceBundleSchema } from "../domain/evidenceBundle.js";

import { processCaptureComparisonSchema } from "../domain/process/processComparison.js";
import { nativeApiInspectionResultSchema } from "../domain/native/nativeApiBoundary.js";
import { hardwareInstructionChannelsResultSchema } from "../domain/firmware/hardwareInstructionChannels.js";
import {
  demangleSwiftSchema,
  inspectMachoSchema,
  inspectPlistSchema,
  inspectSignatureSchema,
  listArchitecturesSchema,
} from "../domain/native/nativeInspection.js";
import { artifactExtractionResultSchema } from "../domain/artifactGraph.js";
import { artifactExtractionSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/artifactExtractionSummarySchemas.js";
import { artifactInspectionResultSchema } from "../domain/artifactInspection.js";
import { interfaceBuilderAnalysisSchema } from "../domain/apple/interfaceBuilderGraph.js";
import { dylibResolutionResultSchema } from "../domain/apple/dylibResolution.js";
import { jvmMemberResultSchema } from "../domain/java/jvmMembers.js";
import { keyedArchiveResultSchema } from "../domain/apple/keyedArchive.js";
import { appleAssetCatalogResultSchema } from "../domain/apple/appleAssetCatalog.js";
import {
  managedArtifactInspectionSchema,
  managedMemberInspectionSchema,
  managedNativeBoundaryInspectionSchema,
} from "../domain/managed/managedArtifact.js";
import { managedMemberComparisonResultSchema } from "../domain/managed/managedMemberComparison.js";
import { managedNativeVerificationResultSchema } from "../domain/managed/managedNativeVerificationSchemas.js";
import { managedReconstructionImportResultSchema } from "../domain/managed/managedReconstruction.js";
import { managedApplicationGraphResultSchema } from "../domain/managed/managedApplicationGraph.js";
import { artifactComparisonResultSchema } from "../domain/artifactComparison.js";
import { artifactFamilyClusteringResultSchema } from "../domain/artifactFamilyClustering.js";
import { functionComparisonResultSchema } from "../domain/functionComparisonSchemas.js";
import { bundleComparisonResultSchema } from "../domain/bundleComparison.js";
import { changedBehaviorResultSchema } from "../domain/changedBehavior.js";
import { callPathResultSchema } from "../domain/callPathSchemas.js";
import { staticRuntimeCorrelationResultSchema } from "../domain/staticRuntimeCorrelation.js";
import { reconstructionVerificationResultSchema } from "../domain/reconstructionVerificationSchemas.js";
import { decompileDirectoryManifestSchema } from "./decompileDirectory.js";
import {
  analysisErrorProjectionSchema,
  analysisInputErrorProjectionSchema,
  analysisResourceErrorProjectionSchema,
  evidenceIntegrityErrorProjectionSchema,
} from "../domain/analysisErrorProjectionSchema.js";
import { relationshipCoverageSchema } from "../domain/relationshipCoverage.js";
import { nativeDispatchMetadataResultSchema } from "../domain/native/objcSwiftMetadata.js";
import { nativeInvestigationTraceSchema } from "../domain/native/nativeInvestigationGraph.js";
import {
  addressedEntry,
  lifecycleResultOf,
  nullableText,
  procedureInfoOutput,
  objcClassDiscoveryOutput,
  evidenceResultOf,
  segmentOutput,
  sessionProviderFacts,
  sessionStatusDetailShapes,
  symbolDiscoveryOutput,
} from "./toolOutputSchemaPrimitives.js";

import { processCaptureSchema } from "../domain/process/processCapture.js";
import { processScenarioPlanSchema } from "../domain/process/processScenario.js";
const contextFacetErrorSchema = z.discriminatedUnion("code", [
  analysisInputErrorProjectionSchema,
  analysisResourceErrorProjectionSchema,
  evidenceIntegrityErrorProjectionSchema,
]);
const contextFacetOf = <Value extends z.ZodType>(value: Value) =>
  z.discriminatedUnion("state", [
    z.object({ state: z.literal("available"), value }),
    z.object({
      state: z.literal("unavailable"),
      reason: z.string(),
      remediation: z.string(),
      error: contextFacetErrorSchema.optional(),
    }),
  ]);
const contextFacetSchema = contextFacetOf(jsonValueSchema);
const bookmarkFacetSchema = contextFacetOf(z.array(analysisBookmarkSchema));

const inventoryOutput = <
  Operation extends NativeInventoryOperation,
  Rows extends z.ZodType,
>(
  operation: Operation,
  rows: Rows,
) =>
  analysisDetailOutputSchemaOf(
    rows,
    nativeInventorySummaryViewResultSchema.extend({
      parent_operation: z.literal(operation),
    }),
  );

export const officialOutputSchemas = {
  search_bytes: evidenceResultOf(byteSearchResultSchema),
  search_instructions: evidenceResultOf(instructionSearchResultSchema),
  derive_byte_signature: evidenceResultOf(byteSignatureResultSchema),
  annotate_native_function: evidenceResultOf(nativeFunctionAnnotationsSchema),
  inspect_native_load_image: analysisDetailOutputSchemaOf(
    nativeLoadImageSchema,
    nativeLoadImageSummaryViewResultSchema,
  ),
  define_native_data_types: evidenceResultOf(nativeDataTypeDefinitionsSchema),
  inspect_native_data_type: evidenceResultOf(nativeDataTypeSchema),
  inspect_native_instruction: evidenceResultOf(nativeInstructionSchema),
  resolve_native_call_targets: evidenceResultOf(nativeCallTargetsSchema),
  address_name: evidenceResultOf(nullableText),
  comment: evidenceResultOf(nullableText),
  current_address: evidenceResultOf(z.string()),
  current_procedure: evidenceResultOf(z.string()),
  current_document: evidenceResultOf(z.string()),
  goto_address: evidenceResultOf(z.string()),
  inline_comment: evidenceResultOf(nullableText),
  list_bookmarks: evidenceResultOf(z.array(analysisBookmarkSchema)),
  list_documents: evidenceResultOf(z.array(z.string())),
  list_names: inventoryOutput("list_names", nativeRows.names),
  list_procedures: inventoryOutput("list_procedures", nativeRows.names),
  list_segments: segmentOutput,
  list_strings: inventoryOutput("list_strings", nativeRows.strings),
  next_address: evidenceResultOf(z.string()),
  prev_address: evidenceResultOf(z.string()),
  procedure_address: analysisDetailOutputSchemaOf(
    nativeObservationSourceSchemas.procedure_address,
    nativeObservationSummaryViewResultSchemas.procedure_address,
  ),
  procedure_assembly: evidenceResultOf(z.string()),
  procedure_callees: analysisDetailOutputSchemaOf(
    nativeObservationSourceSchemas.procedure_callees,
    nativeObservationSummaryViewResultSchemas.procedure_callees,
  ),
  procedure_callers: analysisDetailOutputSchemaOf(
    nativeObservationSourceSchemas.procedure_callers,
    nativeObservationSummaryViewResultSchemas.procedure_callers,
  ),
  procedure_info: procedureInfoOutput,
  read_function_instructions: evidenceResultOf(functionInstructionWindowSchema),
  read_bytes: analysisDetailOutputSchemaOf(
    nativeByteReadSchema,
    nativeByteReadSummaryViewResultSchema,
  ),
  address_to_file_offset: evidenceResultOf(
    z.object({
      address: z.string(),
      file_offset: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
      provider_file_offset: z
        .int()
        .min(0)
        .max(Number.MAX_SAFE_INTEGER)
        .exactOptional()
        .describe(
          "Original coordinate returned by the provider's mapping API.",
        ),
      image_base_file_offset: z
        .int()
        .min(0)
        .max(Number.MAX_SAFE_INTEGER)
        .exactOptional()
        .describe(
          "File offset of the loaded image within its source container; zero for a thin executable.",
        ),
      source_path: z
        .string()
        .exactOptional()
        .describe(
          "Observed original executable path used to verify the file mapping.",
        ),
    }),
  ),
  procedure_references: analysisDetailOutputSchemaOf(
    procedureReferencesSchema,
    nativeProcedureReferencesSummaryViewResultSchema,
  ),
  procedure_pseudo_code: analysisDetailOutputSchemaOf(
    nullableText,
    procedurePseudocodeSummaryViewResultSchema,
  ),
  resolve_containing_procedure: analysisDetailOutputSchemaOf(
    nativeObservationSourceSchemas.resolve_containing_procedure,
    nativeObservationSummaryViewResultSchemas.resolve_containing_procedure,
  ),
  search_procedures: inventoryOutput("search_procedures", nativeRows.names),

  search_strings: inventoryOutput("search_strings", nativeRows.strings),
  set_address_name: evidenceResultOf(z.boolean()),
  set_addresses_names: evidenceResultOf(jsonRecordSchema(z.boolean())),
  set_bookmark: evidenceResultOf(z.boolean()),
  set_comment: evidenceResultOf(z.boolean()),
  set_inline_comment: evidenceResultOf(z.boolean()),
  unset_bookmark: evidenceResultOf(z.boolean()),
  xrefs: analysisDetailOutputSchemaOf(
    nativeAddressListSchema,
    nativeObservationSummaryViewResultSchemas.xrefs,
  ),
} as const satisfies Readonly<Record<string, z.ZodObject>>;

const literalTraceOutput = analysisDetailOutputSchemaOf(
  literalFeatureTraceSchema,
  nativeFeatureTraceSummaryViewResultSchema,
);

const callPathTraceOutput = evidenceResultOf(
  z.object({
    start: z.string(),
    goal: z.string().nullable(),
    direction: z.enum(["forward", "backward"]),
    goal_status: z.enum(["not_requested", "reached", "not_reached", "unknown"]),
    search_scope: z.object({
      graph: z.literal("provider_observed_graph"),
      discovery: coverageStatusSchema,
      observed_goal_status: z.enum([
        "not_requested",
        "reached",
        "not_reached",
        "unknown",
      ]),
    }),
    nodes: z.array(
      z.object({
        address: z.string(),
        depth: z.int().min(0),
      }),
    ),
    edges: z.array(
      z.object({
        source_address: z.string(),
        target_address: z.string(),
        discovery_depth: z.int().min(1),
      }),
    ),
    traversal_path: z.array(z.string()),
    failures: z.array(
      z.object({
        address: z.string(),
        error: analysisErrorProjectionSchema,
      }),
    ),
    relationship_coverage: z.record(z.string(), relationshipCoverageSchema),
    traversal: z.object({
      nodes_visited: z.int().min(1),
    }),
    truncated: z.boolean(),
    residual_unknowns: z.array(z.string()),
    limitations: z.array(z.string()),
  }),
);

export const enhancedOutputSchemas = {
  inspect_native_dispatch_metadata: evidenceResultOf(
    nativeDispatchMetadataResultSchema,
  ),
  trace_native_values: evidenceResultOf(nativeValueTraceSchema),
  trace_native_ui_action: evidenceResultOf(nativeInvestigationTraceSchema),
  get_objc_classes: objcClassDiscoveryOutput,
  get_objc_protocols: symbolDiscoveryOutput("protocols"),
  decompile_all: evidenceResultOf(decompileDirectoryManifestSchema),
  batch_decompile: analysisDetailOutputSchemaOf(
    batchDecompileResultSchema,
    batchDecompileSummaryViewResultSchema,
  ),
  get_call_graph: analysisDetailOutputSchemaOf(
    nativeObservationSourceSchemas.get_call_graph,
    nativeObservationSummaryViewResultSchemas.get_call_graph,
  ),
  analyze_swift_types: evidenceResultOf(
    z.object({
      total: z.int().min(0),
      categories: z.record(
        z.string(),
        z.object({
          count: z.int().min(0),
          items: z.array(
            addressedEntry.extend({
              mangled_names: z.array(z.string()),
            }),
          ),
        }),
      ),
      unclassified: z.array(
        addressedEntry.extend({
          mangled_names: z.array(z.string()),
          reason: z.enum(["category_not_decoded", "conflicting_categories"]),
        }),
      ),
      limitations: z.array(z.string()),
      symbol_inventory_error: analysisErrorProjectionSchema.exactOptional(),
    }),
  ),
  find_xrefs_to_name: evidenceResultOf(
    z.discriminatedUnion("status", [
      z.object({
        status: z.literal("resolved"),
        name: z.string(),
        resolved_name: z
          .string()
          .optional()
          .describe(
            "The provider's name for the resolved symbol when it differs from name, such as the library-qualified import KERNEL32.DLL::VirtualAlloc for VirtualAlloc.",
          ),
        address: z.string(),
        xrefs: nativeAddressListSchema,
        observed_xrefs: z.int().nonnegative().optional(),
        total_xrefs: z.int().nonnegative().nullable().optional(),
        provider_truncated: z.boolean().nullable().optional(),
        truncated: z.boolean().nullable().optional(),
      }),
      z.object({
        status: z.literal("unresolved"),
        name: z.string(),
        reason: z.literal("name_not_found"),
        candidates: z
          .array(z.object({ address: z.string(), name: z.string() }))
          .optional()
          .describe(
            "Observed names equal to the imported name of a library-qualified name whose library the provider does not report. None is selected.",
          ),
      }),
    ]),
  ),
  binary_overview: evidenceResultOf(
    z.object({
      document: z.string(),
      image_base: z.string().min(1).optional(),
      segments: z
        .array(
          z.object({
            name: z.string(),
            start: z.string(),
            end: z.string(),
            length: z.number().min(0).nullable(),
            image_base: z.string().exactOptional(),
            address_space: z.string().exactOptional(),
          }),
        )
        .optional(),
      segment_count: z.int().min(0).optional(),
      procedure_count: z.int().min(0),
      string_count: z.int().min(0),
      inventory_coverage: overviewInventoryCoverageSchema,
    }),
  ),
  analyze_function: analysisDetailOutputSchemaOf(
    functionDossierSchema,
    nativeFunctionSummaryViewResultSchema,
  ),
  inspect_native_api: evidenceResultOf(nativeApiInspectionResultSchema),
  inspect_procedure_hardware_instructions: evidenceResultOf(
    hardwareInstructionChannelsResultSchema,
  ),
  trace_feature: literalTraceOutput,
  trace_call_path: callPathTraceOutput,
} as const satisfies Readonly<Record<string, z.ZodObject>>;

export const nativeOutputSchemas = {
  inspect_byte_entropy: byteEntropyOutputSchema,
  inspect_file_strings: fileStringsOutputSchema,
  observe_native_ui: evidenceResultOf(nativeUiResultSchema),
  capture_native_ui_scenario: evidenceResultOf(nativeUiResultSchema),
  sample_windows_process: evidenceResultOf(windowsProcessSamplingResultSchema),
  observe_native_calls: evidenceResultOf(nativeCallObservationResultSchema),
  inspect_macho: analysisDetailOutputSchemaOf(
    inspectMachoSchema,
    machoSummaryViewResultSchema,
  ),
  inspect_signature: evidenceResultOf(inspectSignatureSchema),
  inspect_plist: evidenceResultOf(inspectPlistSchema),
  list_architectures: evidenceResultOf(listArchitecturesSchema),
  demangle_swift: evidenceResultOf(demangleSwiftSchema),
} as const satisfies Readonly<Record<string, z.ZodObject>>;

export const artifactOutputSchemas = {
  inspect_artifact: analysisDetailOutputSchemaOf(
    artifactInspectionResultSchema,
    artifactInventorySummaryViewResultSchema,
  ),
  extract_artifact: analysisDetailOutputSchemaOf(
    artifactExtractionResultSchema,
    artifactExtractionSummaryViewResultSchema,
  ),
  decode_interface_builder: analysisDetailOutputSchemaOf(
    interfaceBuilderAnalysisSchema,
    interfaceBuilderSummaryViewResultSchema,
  ),
  inspect_jvm_members: evidenceResultOf(jvmMemberResultSchema),
  inspect_keyed_archive: evidenceResultOf(keyedArchiveResultSchema),
  inspect_asset_catalog: evidenceResultOf(appleAssetCatalogResultSchema),
  trace_dylib_resolution: evidenceResultOf(dylibResolutionResultSchema),
} as const satisfies Readonly<Record<string, z.ZodObject>>;

export const managedOutputSchemas = {
  inspect_managed_artifact: analysisDetailOutputSchemaOf(
    managedArtifactInspectionSchema,
    managedArtifactSummaryViewResultSchema,
  ),
  inspect_managed_members: analysisDetailOutputSchemaOf(
    managedMemberInspectionSchema,
    managedMemberSummaryViewResultSchema,
  ),
  inspect_managed_native_boundaries: evidenceResultOf(
    managedNativeBoundaryInspectionSchema,
  ),
} as const satisfies Readonly<Record<string, z.ZodObject>>;

export const managedWorkflowOutputSchemas = {
  compare_managed_members: evidenceResultOf(
    managedMemberComparisonResultSchema,
  ),
  verify_managed_native_boundaries: evidenceResultOf(
    managedNativeVerificationResultSchema,
  ),
  import_managed_reconstruction: evidenceResultOf(
    managedReconstructionImportResultSchema,
  ),
  project_managed_application_graph: evidenceResultOf(
    managedApplicationGraphResultSchema,
  ),
} as const satisfies Readonly<Record<string, z.ZodObject>>;

export const sessionOutputSchemas = {
  reset_investigation: lifecycleResultOf(resetInvestigationReceiptSchema),
  open_binary: openBinaryOutputSchema,
  open_bundle_resources: lifecycleResultOf(bundleResourceRootSchema),
  close_binary: lifecycleResultOf(
    z.union([
      z.null(),
      z.object({
        path: z.string(),
        bytes: z.int().min(0),
        primitive_entries: z
          .int()
          .min(0)
          .describe("Retained eligible primitive query bindings."),
        workflow_entries: z
          .int()
          .min(0)
          .describe("Retained eligible composed workflow bindings."),
        evidence_records: z
          .int()
          .min(0)
          .describe(
            "All retained Evidence records, including observations without replay bindings.",
          ),
        checkpoint: discardedCheckpointEditsSchema.optional(),
        retained_database: retainedDatabaseReceiptSchema.optional(),
      }),
      z.strictObject({
        checkpoint: discardedCheckpointEditsSchema,
        retained_database: retainedDatabaseReceiptSchema.optional(),
      }),
      z.strictObject({ retained_database: retainedDatabaseReceiptSchema }),
    ]),
  ),
  binary_session: lifecycleResultOf(
    z.union(
      sessionStatusDetailShapes.flatMap((detail) => [
        sessionProviderFacts.extend({ open: z.literal(false), ...detail }),
        sessionProviderFacts.extend({
          open: z.literal(true),
          session_kind: z.literal("bundle_resources"),
          resource_root: bundleResourceRootSchema,
          ...detail,
        }),
        ...liveBinaryTargetSummaryVariants.map((variant) =>
          sessionProviderFacts.extend({
            open: z.literal(true),
            ...variant.shape,
            ...detail,
          }),
        ),
      ]),
    ),
  ),
  export_evidence_bundle: lifecycleResultOf(evidenceBundleExportReceiptSchema),
  get_evidence_bundle: lifecycleResultOf(
    z.union([
      evidenceBundleSchema,
      evidenceBundleSummarySchema,
      evidenceRecordSelectionSchema,
      evidenceLinkInspectionSchema,
      compactEvidenceBundleSummarySchema,
      compactEvidenceLinkInspectionSchema,
    ]),
  ),
  get_navigation_context: lifecycleResultOf(
    z.object({
      document: z.string(),
      address: z.string(),
      procedure: z.union([z.string(), z.null()]),
    }),
  ),
  inspect_address_context: lifecycleResultOf(
    z.object({
      address: z.string(),
      document: z.string().nullable(),
      name: contextFacetSchema,
      procedure: contextFacetSchema,
      comment: contextFacetSchema,
      inline_comment: contextFacetSchema,
      bookmarks: bookmarkFacetSchema,
    }),
  ),
  import_evidence_bundle: lifecycleResultOf(
    z.object({
      imported: z.int().min(0),
      unknowns_added: z.int().min(0),
      total: z.int().min(0),
    }),
  ),
  capture_process_scenario: evidenceResultOf(
    z
      .union([processCaptureSchema, processScenarioPlanSchema])
      .describe(
        `A capture, or the plan a dry run produced without launching a process. ${processCaptureSchema.description ?? ""}`,
      ),
  ),
  compare_process_captures: evidenceResultOf(processCaptureComparisonSchema),
  compare_artifacts: analysisDetailOutputSchemaOf(
    artifactComparisonResultSchema,
    artifactComparisonSummaryViewResultSchema,
  ),
  cluster_artifacts: analysisDetailOutputSchemaOf(
    artifactFamilyClusteringResultSchema,
    artifactFamilyClusteringSummaryViewResultSchema,
  ),
  compare_functions: evidenceResultOf(functionComparisonResultSchema),
  match_native_functions: analysisDetailOutputSchemaOf(
    nativeFunctionMatchingSchema,
    nativeFunctionMatchingSummaryViewResultSchema,
  ),
  compare_bundles: analysisDetailOutputSchemaOf(
    bundleComparisonResultSchema,
    bundleComparisonSummaryViewResultSchema,
  ),
  find_changed_behavior: evidenceResultOf(changedBehaviorResultSchema),
  build_call_path: evidenceResultOf(callPathResultSchema),
  correlate_static_and_runtime: evidenceResultOf(
    staticRuntimeCorrelationResultSchema,
  ),
  verify_reconstruction: evidenceResultOf(
    reconstructionVerificationResultSchema,
  ),
  list_unknowns: lifecycleResultOf(
    z.object({
      items: z.array(residualUnknownSchema),
      total: z.int().min(0),
      offset: z.int().min(0),
      next_offset: z.int().min(0).nullable(),
    }),
  ),
  record_unknown: lifecycleResultOf(residualUnknownSchema),
  update_unknown: lifecycleResultOf(residualUnknownSchema),
  verify_unknown_resolution: lifecycleResultOf(
    z.object({
      valid: z.boolean(),
      truthVerified: z.boolean(),
      unknown: residualUnknownSchema,
    }),
  ),
} as const satisfies Readonly<Record<string, z.ZodObject>>;
