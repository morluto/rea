import { z } from "zod";

import { absoluteLocalPathStringSchema } from "../../domain/localPath.js";
import { presentRootDiscriminator } from "../../domain/schemaAnnotations.js";
import { toolContractMetadata, toolEffects } from "../toolEffects.js";
import type { ToolContract } from "../toolContractTypes.js";
import {
  javaScriptRoutesCompleteDeliveryShape,
  javaScriptRoutesSummaryDeliveryShape,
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
/** Caller-selected delivery of a completed JavaScript application analysis. */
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
  description:
    'Build a static application graph from a local ASAR, extracted JavaScript app, or JavaScript source file without executing it. Supply input_path, e.g. {input_path:"/apps/client",source_paths:["main.js"],detail:"summary"}. Copy source_paths exactly from the inventory, not host-absolute paths inferred from input_path. Returns nodes, edges, semantic relations, integrity contradictions, coverage and unknowns. source_paths limits source analysis to exact inventoried paths without narrowing inventory or artifact identity; dependencies are not implicitly analyzed and unselected sources remain unknown. detail summary reduces delivery, retaining complete Evidence for inspect_analysis_view; it does not reduce analysis. With summary detail, view {kind:"javascript-routes",collection:"routes",offset:0,limit:64} selects static route patterns; static routes do not prove reachability or the complete route set; {kind:"javascript-fact-groups",where:{kinds:["ipc-channel"]},group_by:["operation","channel"]} counts distinct IPC channels, and javascript-facts with the same where reads their observations. Integrity mismatches fail by default; record-and-continue retains untrusted observed bytes and partial coverage. analysis_timeout_ms is a per-source provider budget, including preload discovery when module .js files are present. timeout_policy record-and-continue records a timed-out source and continues; there is no separate whole-run time limit unless bounded by a smaller analysis_timeout_ms, source_paths, or caller cancellation. A host-only timeout needs a longer client deadline, not that budget; do not repeat unchanged work or assume it stopped. If configuration cannot be edited, report the host setting (Codex: mcp_servers.<server>.tool_timeout_sec, seconds).',
  kind: "electron-provider",
  inputSchema: analyzeJavaScriptApplicationRequestSchema,
  outputSchema: applicationOutputSchema,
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
  ],
} as const satisfies ToolContract;
