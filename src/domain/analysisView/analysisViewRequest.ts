import { webSourceLocationViewRequestSchema } from "./webSourceLocationView.js";
import { nativeProcedureReferencesViewRequestSchema } from "./nativeProcedureReferencesView.js";
import { graphqlContractViewRequestSchema } from "../apiContract/graphqlContractQuery.js";
import { playwrightTraceViewRequestSchema } from "../playwrightTrace/playwrightTraceQuery.js";
import { apiContractViewRequestSchema } from "../apiContract/apiContractQuery.js";
import {
  nativeObservationViewRequestSchema,
  nativeContextViewRequestSchema,
} from "./nativeObservationSchemas.js";
import { nativeInstructionReferencesRequestSchema } from "./nativeInstructionReferencesView.js";
import { devicetreeViewRequestSchema } from "./devicetreeView.js";
import { espNvsViewRequestSchema } from "./espNvsView.js";
import { firmwareHardwareFootprintViewRequestSchema } from "./firmwareHardwareFootprintView.js";
import { firmwareMmioViewRequestSchema } from "./firmwareMmioView.js";
import { firmwareVectorTableViewRequestSchema } from "./firmwareVectorTableView.js";
import { labviewArtifactViewRequestSchema } from "./labviewArtifactView.js";
import { uefiExtractionViewRequestSchema } from "./uefiExtractionView.js";
import { uefiFirmwareViewRequestSchema } from "./uefiFirmwareView.js";
import { apkSignatureViewRequestSchema } from "../apkSignature/apkSignatureQuery.js";
import { erlangBeamViewRequestSchema } from "./erlangBeamView.js";
import { pythonPycViewRequestSchema } from "./pythonPycView.js";
import { nativeExportsViewRequestSchema } from "./nativeExportsView.js";
import { elfDependenciesViewRequestSchema } from "./elfDependenciesView.js";
import { javaScriptRoutesViewRequestSchema } from "./javascriptRoutesView.js";
import { webBundleViewRequestSchema } from "./webBundleView.js";
import { webPageViewRequestSchema } from "./webPageView.js";
import { webExecutionViewRequestSchema } from "./webExecutionView.js";
import { apktoolResourcesViewRequestSchema } from "../apktool/apktoolResourcesQuery.js";
import { androidReferencesViewSchema } from "../android/androidReferencesQuery.js";
import { androidClassViewRequestSchema } from "../android/androidClassQuery.js";
import { sourceToBundleViewRequestSchema } from "./sourceToBundleView.js";
import { endpointComparisonViewRequestSchema } from "./endpointComparisonView.js";
import { featureTraceViewRequestSchema } from "./featureTraceView.js";
import { nativeFeatureTraceViewRequestSchema } from "./nativeFeatureTraceView.js";
import { batchDecompileViewRequestSchema } from "./batchDecompileView.js";
import { gpuCodeObjectsViewRequestSchema } from "./gpuCodeObjectsView.js";
import { modelArtifactViewRequestSchema } from "../model/modelArtifactQuery.js";
import { rustBinaryViewRequestSchema } from "../rust/rustBinaryQuery.js";
import { goBinaryViewRequestSchema } from "./goBinaryView.js";
import { cycloneDxViewRequestSchema } from "./cyclonedxView.js";
import { nativeFunctionMatchingViewRequestSchema } from "./nativeFunctionMatchingView.js";
import { protobufViewRequestSchema } from "./protobufCaptureView.js";
import {
  nativeInventoryAliasViewRequestSchema,
  nativeInventoryViewRequestSchema,
} from "./nativeInventoryView.js";
import { evidenceJsonViewRequestSchema } from "./evidenceJsonView.js";
import { byteEntropyViewRequestSchema } from "./byteEntropyView.js";
import { fileStringsViewRequestSchema } from "./fileStringsView.js";

import {
  evidenceFileReferenceSchema,
  retainedEvidenceReferenceSchema,
} from "../evidenceReference.js";
import { z } from "zod";
import { browserScenarioViewRequestSchema } from "./browserScenarioViewSchemas.js";
import { nativeLoadImageViewRequestSchema } from "./nativeLoadImageView.js";
import { desktopViewRequestSchema } from "./desktopApplicationView.js";
import { javascriptModuleReferencesRequestSchema } from "./javascriptModuleReferences.js";
import {
  javascriptFactGroupsViewRequestSchema,
  javascriptFactsViewRequestSchema,
} from "./javascriptFactsView.js";
import { evidenceSchema } from "../evidence.js";
import { declareEvidenceReferenceAlternative } from "../evidenceInputContract.js";
import { apiSurfaceViewSchema } from "./apiSurfaceSchema.js";
import { evmViewRequestSchema } from "./evmInterfaceView.js";
import { artifactInventoryViewRequestSchema } from "./artifactInventoryView.js";
import { artifactExtractionViewRequestSchema } from "./artifactExtractionView.js";
import { managedViewRequestSchema } from "./managedArtifactView.js";
import { managedMembersViewRequestSchema } from "./managedMemberViewSchemas.js";
import { wasmViewRequestSchema } from "./wasmArtifactView.js";
import { machoViewRequestSchema } from "./machoView.js";
import { interfaceBuilderViewRequestSchema } from "./interfaceBuilderView.js";
import { captureViewRequestSchema } from "./webNetworkCaptureView.js";
import { environmentManifestViewRequestSchema } from "./environmentManifestView.js";
import { environmentStateViewRequestSchema } from "./environmentStateView.js";
import { environmentCoverageViewRequestSchema } from "./environmentCoverageView.js";
import { pcapViewRequestSchema } from "./pcapCaptureView.js";
import { qlogViewRequestSchema } from "./qlogCaptureView.js";
import { androidViewRequestSchema } from "../android/androidPackageQuery.js";
import { androidJniViewRequestSchema } from "../android/androidJniQuery.js";
import { dartAotViewRequestSchema } from "./dartAotView.js";
import { il2cppMetadataViewRequestSchema } from "./il2cppMetadataView.js";
import {
  facetViewSchema,
  itemViewSchema,
  nativeViewSchema,
  pageViewSchema,
  summaryViewSchema,
} from "./analysisViewShape.js";
export const recordedArrayViewSchema = z.strictObject({
  kind: z.literal("recorded-array"),
  path: z
    .array(z.string())
    .describe(
      "Exact object-member path from the parent Evidence raw_result to the recorded array. The provider defines the values and their coverage.",
    ),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(64),
});

/** Caller-selected projection of already completed analysis Evidence. */
export const analysisViewRequestSchema = z.discriminatedUnion("kind", [
  nativeInventoryAliasViewRequestSchema,
  nativeInstructionReferencesRequestSchema,
  nativeObservationViewRequestSchema,
  nativeContextViewRequestSchema,
  recordedArrayViewSchema,
  evidenceJsonViewRequestSchema,
  byteEntropyViewRequestSchema,
  fileStringsViewRequestSchema,
  devicetreeViewRequestSchema,
  espNvsViewRequestSchema,
  firmwareHardwareFootprintViewRequestSchema,
  firmwareMmioViewRequestSchema,
  firmwareVectorTableViewRequestSchema,
  labviewArtifactViewRequestSchema,
  uefiFirmwareViewRequestSchema,
  uefiExtractionViewRequestSchema,
  erlangBeamViewRequestSchema,
  pythonPycViewRequestSchema,
  nativeExportsViewRequestSchema,
  elfDependenciesViewRequestSchema,
  javaScriptRoutesViewRequestSchema,
  webBundleViewRequestSchema,
  webPageViewRequestSchema,
  webExecutionViewRequestSchema,
  apktoolResourcesViewRequestSchema,
  androidReferencesViewSchema,
  androidClassViewRequestSchema,
  nativeFunctionMatchingViewRequestSchema,
  sourceToBundleViewRequestSchema,
  endpointComparisonViewRequestSchema,
  apiContractViewRequestSchema,
  graphqlContractViewRequestSchema,
  playwrightTraceViewRequestSchema,
  featureTraceViewRequestSchema,
  nativeFeatureTraceViewRequestSchema,
  batchDecompileViewRequestSchema,
  summaryViewSchema,
  webSourceLocationViewRequestSchema,
  goBinaryViewRequestSchema,
  rustBinaryViewRequestSchema,
  cycloneDxViewRequestSchema,
  desktopViewRequestSchema,
  facetViewSchema,
  itemViewSchema,
  pageViewSchema,
  javascriptModuleReferencesRequestSchema,
  javascriptFactsViewRequestSchema,
  javascriptFactGroupsViewRequestSchema,
  nativeViewSchema,
  nativeInventoryViewRequestSchema,
  nativeProcedureReferencesViewRequestSchema,
  nativeLoadImageViewRequestSchema,
  artifactInventoryViewRequestSchema,
  artifactExtractionViewRequestSchema,
  wasmViewRequestSchema,
  machoViewRequestSchema,
  interfaceBuilderViewRequestSchema,
  evmViewRequestSchema,
  managedViewRequestSchema,
  managedMembersViewRequestSchema,
  androidViewRequestSchema,
  androidJniViewRequestSchema,
  apiSurfaceViewSchema,
  environmentManifestViewRequestSchema,
  environmentStateViewRequestSchema,
  environmentCoverageViewRequestSchema,
  captureViewRequestSchema,
  browserScenarioViewRequestSchema,
  protobufViewRequestSchema,
  qlogViewRequestSchema,
  pcapViewRequestSchema,
  dartAotViewRequestSchema,
  il2cppMetadataViewRequestSchema,
  apkSignatureViewRequestSchema,
  modelArtifactViewRequestSchema,
  gpuCodeObjectsViewRequestSchema,
]);

// The application owns admission and authenticated Evidence parsing. SDK and
// CLI envelope parsing must borrow this unknown value rather than clone it
// before admission. Advertise the owning Evidence contract in both dialects.
const inlineEvidenceInputSchema = z.unknown().nonoptional();
inlineEvidenceInputSchema._zod.processJSONSchema =
  evidenceSchema._zod.processJSONSchema;

/** Unauthenticated inline input, an exact same-session retained reference, or one local Evidence file. */
export const analysisViewSourceSchema = declareEvidenceReferenceAlternative(
  z.discriminatedUnion("kind", [
    retainedEvidenceReferenceSchema,
    z.strictObject({
      kind: z.literal("inline"),
      evidence: inlineEvidenceInputSchema,
    }),
    evidenceFileReferenceSchema,
  ]),
);

/** Public inspect_analysis_view input. */
export const inspectAnalysisViewInputSchema = z
  .strictObject({
    source: analysisViewSourceSchema,
    view: analysisViewRequestSchema,
    retain_page: z
      .boolean()
      .exactOptional()
      .describe(
        "Set false to read an evidence-json page of a retained record without keeping the page as new Evidence. Defaults to true.",
      ),
  })
  .refine(
    (input) =>
      input.retain_page === undefined ||
      (input.source.kind === "retained-evidence" &&
        input.view.kind === "evidence-json"),
    {
      path: ["retain_page"],
      message:
        "retain_page applies only to evidence-json pages of retained Evidence",
    },
  );

export type AnalysisViewRequest = z.output<typeof analysisViewRequestSchema>;
export type InspectAnalysisViewInput = z.output<
  typeof inspectAnalysisViewInputSchema
>;
