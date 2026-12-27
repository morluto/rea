import { z } from "zod";
import { artifactReportSourceSchema } from "./artifactReportSource.js";
import { absoluteLocalPathStringSchema } from "./localPath.js";
import { webScriptExportManifestSchema } from "./webScriptExport.js";

export const selectedWebScriptInputSchema = z.strictObject({
  manifest_path: absoluteLocalPathStringSchema.describe(
    "Absolute export_web_scripts manifest path",
  ),
  script_index: z.int().min(0).describe("Zero-based index in manifest.scripts"),
});
export type SelectedWebScriptInput = z.output<
  typeof selectedWebScriptInputSchema
>;

export const webArtifactFileSchema = artifactReportSourceSchema(z.int().min(0));

export const selectedWebScriptArtifactsSchema = z.strictObject({
  manifest: webScriptExportManifestSchema,
  manifestFile: webArtifactFileSchema,
  sourceFile: webArtifactFileSchema,
  source: z.string(),
});
export type SelectedWebScriptArtifacts = z.output<
  typeof selectedWebScriptArtifactsSchema
>;

export const capturedWebManifestIdentitySchema = webArtifactFileSchema.extend({
  reported_output_directory: z.string(),
  ...webScriptExportManifestSchema.pick({
    capture_path: true,
    capture_sha256: true,
    capture_kind: true,
    capture_completeness: true,
    source_evidence_id: true,
  }).shape,
});
