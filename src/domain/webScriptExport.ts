import type { LogicalPathFields } from "./logicalPathRoot.js";
import { z } from "zod";

import { browserCompletenessSchema } from "./browserCompleteness.js";
import { browserScenarioCompletenessSchema } from "./browserScenarioCaptureValues.js";
import { artifactReportSourceSchema } from "./artifactReportSource.js";
import { digestSchema, prefixedDigestSchema } from "./digests.js";
import { absoluteLocalPathStringSchema } from "./localPath.js";
import { evidenceInputSchema } from "./evidenceReference.js";

export const WEB_SCRIPT_CAPTURE_PRODUCERS = [
  "inspect_web_page",
  "capture_browser_scenario",
] as const;

/** Filesystem facts owned by the web-script export contract. */
export const WEB_SCRIPT_EXPORT_LOGICAL_PATH_FIELDS = {
  parameters: [["capture_path"], ["output_directory"]],
  result: [
    ["capture_path"],
    ["output_directory"],
    ["analysis_input", "input_path"],
    ["manifest", "path"],
  ],
} as const satisfies LogicalPathFields;

/** Export already captured scripts into one absent, caller-selected directory. */
export const exportWebScriptsInputSchema = z
  .strictObject({
    capture_path: absoluteLocalPathStringSchema
      .describe(
        "Absolute filesystem path to saved inspect_web_page or capture_browser_scenario JSON, normalized result or complete Evidence. Supply this or capture.",
      )
      .optional(),
    capture: evidenceInputSchema
      .describe(
        "Complete inspect_web_page or capture_browser_scenario Evidence, or a retained-evidence reference to it or to its inspect_analysis_view summary. Supply this or capture_path.",
      )
      .optional(),
    output_directory: absoluteLocalPathStringSchema.describe(
      "Absolute absent filesystem directory for verified scripts and manifest; parent directory must exist",
    ),
  })
  .refine(
    (input) =>
      (input.capture_path === undefined) !== (input.capture === undefined),
    {
      message: "Supply exactly one of capture_path or capture",
      path: ["capture"],
    },
  );
export type ExportWebScriptsInput = z.output<
  typeof exportWebScriptsInputSchema
>;

const sourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("worker-script"),
    target_id: z.string().min(1),
    script_id: z.string().min(1),
    execution_context_id: z.number().int().nullable(),
    page_target_id: z.string().nullable(),
    ownership: z.enum(["page_related", "service_worker_client", "unknown"]),
    is_module: z.boolean().nullable(),
    language: z.string().nullable(),
    source_map_url: z.string().nullable(),
  }),
  z.strictObject({
    kind: z.literal("page-script"),
    script_key: z.string().min(1),
    frame_id: z.string().nullable(),
    is_module: z.boolean().nullable(),
    language: z.string().nullable(),
    source_map_url: z.string().nullable(),
  }),
  z.strictObject({
    kind: z.literal("scenario-response"),
    transaction_id: z.string().min(1),
    request_sequence: z.int().min(1),
    response_sequence: z.int().min(1).nullable(),
    status: z.number().nullable(),
  }),
]);

export const exportedWebScriptSchema = z.strictObject({
  source: sourceSchema,
  url: z.string(),
  content: z.discriminatedUnion("state", [
    z.strictObject({
      state: z.literal("exported"),
      relative_path: z.string().min(1),
      layout: z.enum(["url-path", "isolated"]),
      layout_reason: z.string().nullable(),
      sha256: digestSchema,
      bytes: z.int().min(0),
      media_type: z.string().nullable(),
      redacted: z.boolean().nullable(),
      representation: z.enum([
        "debugger-source-utf8",
        "playwright-response-body-bytes",
        "browser-decoded-response-bytes",
      ]),
    }),
    z.strictObject({
      state: z.literal("unavailable"),
      reason: z.string().min(1),
      message: z.string().min(1),
    }),
  ]),
});
export type ExportedWebScript = z.output<typeof exportedWebScriptSchema>;

export const webScriptExportManifestSchema = z.strictObject({
  capture_path: z.string().min(1).nullable(),
  capture_sha256: digestSchema.nullable(),
  capture_kind: z.enum(["page-inspection", "browser-scenario"]),
  source_evidence_id: prefixedDigestSchema("ev").nullable(),
  capture_completeness: z.union([
    browserCompletenessSchema,
    browserScenarioCompletenessSchema,
  ]),
  worker_coverage: z
    .array(
      z.strictObject({
        target_id: z.string().min(1),
        completeness: browserCompletenessSchema.nullable(),
        limitations: z.array(z.string()),
      }),
    )
    .optional()
    .describe(
      "Per-worker capture coverage, including workers without scripts; null completeness means no worker observation was retained in the input capture",
    ),
  output_directory: z.string().min(1),
  analysis_input: z
    .strictObject({
      input_path: z.string().min(1),
      format: z.literal("directory"),
    })
    .nullable(),
  scripts: z.array(exportedWebScriptSchema),
  limitations: z.array(z.string()),
});

export const webScriptExportResultSchema = webScriptExportManifestSchema.extend(
  {
    manifest: artifactReportSourceSchema(z.int().min(0)),
  },
);
export type WebScriptExportResult = z.output<
  typeof webScriptExportResultSchema
>;

export interface WebScriptExportPartialObservation {
  readonly kind: "web-script-export";
  readonly result: WebScriptExportResult;
}

export interface CapturedWebScript {
  readonly source: ExportedWebScript["source"];
  readonly url: string;
  readonly content:
    | {
        readonly state: "captured";
        readonly bytes: Buffer;
        readonly sha256: string;
        readonly media_type: string | null;
        readonly redacted: boolean | null;
        readonly representation: Extract<
          ExportedWebScript["content"],
          { readonly state: "exported" }
        >["representation"];
      }
    | Extract<ExportedWebScript["content"], { state: "unavailable" }>;
}
