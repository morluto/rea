import { z } from "zod";
import { analysisDetailSchema } from "./analysisDetail.js";
import {
  webExecutionPageViewResultSchema,
  webExecutionSummaryViewResultSchema,
} from "../domain/analysisView/summarySchemas/webExecutionSummarySchemas.js";
import type { ToolContract } from "./toolContractTypes.js";
import {
  toolContractMetadata,
  browserEvidenceEffects,
  toolEffects,
} from "./toolEffects.js";
import { evidenceResultOf } from "./toolOutputSchemaPrimitives.js";
import {
  observeWebExecutionInputSchema,
  webExecutionSchema,
} from "../domain/webExecution.js";
import {
  inspectWebEventListenersInputSchema,
  webEventListenersSchema,
} from "../domain/webEventListeners.js";

export const WEB_RUNTIME_TOOL_CONTRACTS = [
  {
    name: "observe_web_execution",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata(
      "observe_web_execution",
      toolEffects({
        mutatesTarget: true,
        mutatesSession: true,
        accessesNetwork: true,
        mayDiscardData: true,
        idempotent: false,
      }),
    ),
    description:
      'Instrument one selected CDP page for a finite, externally driven precise coverage window. Resets execution counters and prevents optimized execution until stopped. Returns complete nested UTF-16 ranges/counts, independently hashed script text and request initiator associations by session script ID. Does not navigate, click, evaluate selected code or close the externally owned page. Navigation ends document-scoped collection; workers and UI causality remain outside this claim. Emits an actual armed progress notification before external actions. Omitted detail returns the observation inline when it fits the agent result budget; when the session retains Evidence and offers inspect_analysis_view, a larger observation returns its retained summary, or resource_constraint with details.reported_limits.agent_budget.next when the summary is over the budget or cannot be retained. Other sessions return complete Evidence within the transport limit. Page functions, requests, sources or source-text with inspect_analysis_view view {kind: "web-execution", collection}. complete or summary forces that shape.',
    kind: "browser-provider",
    inputSchema: observeWebExecutionInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: evidenceResultOf(
      z.union([
        webExecutionSchema,
        webExecutionSummaryViewResultSchema,
        webExecutionPageViewResultSchema,
      ]),
    ),
    examples: [
      {
        title: "Attribute externally triggered page execution",
        input: {
          cdp_endpoint: "http://127.0.0.1:9222",
          target_id: "TARGET_ID_FROM_LIST_BROWSER_TARGETS",
          observation_ms: 10_000,
        },
      },
    ],
  },
  {
    name: "inspect_web_event_listeners",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata(
      "inspect_web_event_listeners",
      browserEvidenceEffects,
    ),
    description:
      "Inspect listeners registered directly on the first main-document CSS match in one selected CDP page. Returns event flags, native callback locations, source ownership and exact script text/digests inline. Does not dispatch events, evaluate JavaScript or invoke handlers. Delegated ancestor/framework listeners and execution history remain unknown. Releases REA's object group and transport, preserving the external page.",
    kind: "browser-provider",
    inputSchema: inspectWebEventListenersInputSchema,
    outputSchema: evidenceResultOf(webEventListenersSchema),
    examples: [
      {
        title: "Find a selected button's callback source",
        input: {
          cdp_endpoint: "http://127.0.0.1:9222",
          target_id: "TARGET_ID_FROM_LIST_BROWSER_TARGETS",
          selector: "#submit",
        },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
