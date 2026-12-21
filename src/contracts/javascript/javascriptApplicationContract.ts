import { z } from "zod";
import {
  ipcChannelGroupsView,
  packageFactsView,
} from "./javascriptViewExamples.js";

import { absoluteLocalPathStringSchema } from "../../domain/localPath.js";
import { presentRootDiscriminator } from "../../domain/schemaAnnotations.js";
import { toolContractMetadata, toolEffects } from "../toolEffects.js";
import type { ToolContract } from "../toolContractTypes.js";
import {
  javaScriptRoutesCompleteDeliveryShape,
  javaScriptRoutesSummaryDeliveryShape,
  javaScriptRoutesViewRequestSchema,
} from "../../domain/analysisView/javascriptRoutesView.js";
import { javascriptApplicationSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/javascriptApplicationSummarySchema.js";
import { javaScriptRoutesViewResultSchema } from "../../domain/analysisView/summarySchemas/javascriptRoutesSummarySchema.js";
import { analysisDetailOutputSchemaOf } from "../analysisDetail.js";
import {
  analyzeJavaScriptApplicationInputSchema,
  javascriptApplicationAnalysisResultSchema,
} from "../../domain/javascript/javascriptApplicationAnalysis.js";

const javascriptApplicationMcpInputSchema =
  analyzeJavaScriptApplicationInputSchema.extend({
    input_path: absoluteLocalPathStringSchema.describe(
      "Absolute path to the JavaScript application on the machine running REA.",
    ),
  });
const analyzeJavaScriptApplicationRequestSchema = presentRootDiscriminator(
  z.discriminatedUnion("detail", [
    javascriptApplicationMcpInputSchema.extend(
      javaScriptRoutesCompleteDeliveryShape,
    ),
    javascriptApplicationMcpInputSchema.extend(
      javaScriptRoutesSummaryDeliveryShape,
    ),
  ]),
  "detail",
);
const applicationOutputSchema = analysisDetailOutputSchemaOf(
  javascriptApplicationAnalysisResultSchema,
  z.union([
    javascriptApplicationSummaryViewResultSchema,
    javaScriptRoutesViewResultSchema,
  ]),
);

const routeCollections = javaScriptRoutesViewRequestSchema.options
  .map(({ shape }) => shape.collection.value)
  .join(", ");

const routesInput = {
  input_path: "/apps/client",
  detail: "summary",
  view: {
    kind: "javascript-routes",
    collection: "routes",
    offset: 0,
    limit: 64,
  },
} as const satisfies z.input<typeof analyzeJavaScriptApplicationRequestSchema>;

export const JAVASCRIPT_APPLICATION_CONTRACT = {
  name: "analyze_javascript_application",
  availability: "standalone",
  cli: true,
  ...toolContractMetadata(
    "analyze_javascript_application",
    toolEffects({
      mutatesSession: true,
      writesFilesystem: true,
      launchesProcess: true,
    }),
  ),
  description: [
    "Build a static application graph from a local ASAR or extracted JavaScript app without executing it. Supply input_path. Returns nodes, edges, semantic relations, integrity contradictions, coverage and unknowns.",
    "Copy source_paths exactly from the inventory. They limit source analysis while preserving inventory and artifact identity. Unselected sources, including dependencies, remain unknown.",
    'detail "summary" retains complete Evidence and reduces delivery only. Omit detail for complete Evidence when it fits the agent result budget or a retained summary above it. detail "complete" requests full inline delivery.',
    `This tool accepts only javascript-routes as view, with summary detail, e.g. ${JSON.stringify(routesInput)}.`,
    `Choose \`view.collection\` from ${routeCollections}.`,
    "Paged collections accept `view.offset` at least 0 and `view.limit` greater than 0. Static patterns do not prove reachability or completeness.",
    'For retained facts, request detail "summary" without view. Call inspect_analysis_view if available. Keep example.arguments.source or use source.kind "retained-evidence" with source.evidence_id from normalized_result.parent_evidence_id. The top-level evidence_id identifies the summary.',
    `Choose the reader's view by task. To group IPC channels use ${JSON.stringify(ipcChannelGroupsView)}.`,
    `To read individual observations use javascript-facts with property_keys. For package metadata use ${JSON.stringify(packageFactsView)}. Replace property_keys with exactly the fields requested.`,
    "Integrity mismatches fail by default. record-and-continue retains untrusted observed bytes and partial coverage.",
    "analysis_timeout_ms is a per-source provider budget. A host-only timeout needs a longer client deadline. Do not repeat unchanged work or assume it stopped. If configuration cannot be edited, report the host setting (Codex: mcp_servers.<server>.tool_timeout_sec, seconds).",
  ].join(" "),
  kind: "electron-provider",
  inputSchema: analyzeJavaScriptApplicationRequestSchema,
  outputSchema: applicationOutputSchema,
  retainedViewExample: packageFactsView,
  examples: [
    {
      title: "Analyze one local JavaScript application",
      input: {
        input_path: "/Applications/Example.app/Contents/Resources/app.asar",
        format: "auto",
        integrity_policy: "fail",
      },
    },
    {
      title: "Analyze selected entry sources before unrelated vendor files",
      input: {
        input_path: "/Applications/Example.app/Contents/Resources/app.asar",
        source_paths: ["package.json", "main.js", "preload.js"],
        detail: "summary",
      },
    },
    {
      title: "Retain the complete analysis and return its summary view",
      input: {
        input_path: "/Applications/Example.app/Contents/Resources/app.asar",
        detail: "summary",
      },
    },
    {
      title: "Read static route patterns from a local application",
      input: routesInput,
    },
  ],
} as const satisfies ToolContract;
