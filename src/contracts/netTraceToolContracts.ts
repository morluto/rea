import {
  netTraceCompleteDeliveryShape,
  netTraceSummaryDeliveryShape,
} from "../domain/analysisView/netTraceView.js";
import { netTraceSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/netTraceSummarySchema.js";
import { netTraceSchema } from "../domain/netTrace/netTrace.js";
import { inspectNetTraceInputSchema } from "../domain/netTrace/netTraceQuery.js";
import { presentRootDiscriminator } from "../domain/schemaAnnotations.js";
import { analysisDetailOutputSchemaOf } from "./analysisDetail.js";
import { evidenceEffects, toolContractMetadata } from "./toolEffects.js";
import type { ToolContract } from "./toolContractTypes.js";
import { z } from "zod";

export const inspectNetTraceRequestSchema = presentRootDiscriminator(
  z.discriminatedUnion("detail", [
    inspectNetTraceInputSchema.extend(netTraceCompleteDeliveryShape),
    inspectNetTraceInputSchema.extend(netTraceSummaryDeliveryShape),
  ]),
  "detail",
);

export const NETTRACE_TOOL_CONTRACTS = [
  {
    name: "inspect_nettrace",
    cli: true,
    ...toolContractMetadata("inspect_nettrace", evidenceEffects),
    kind: "application",
    description:
      "Inventory the events recorded in one saved .NET EventPipe trace (.nettrace, as written by dotnet-trace) offline. NetTrace versions 4 and 5 are read; a later version is named in format_version and diagnostics with source_coverage.status not-decoded, and nothing else is reported for it. event_types lists each recorded event identity once (provider, event ID, name, version, level, keywords, opcode) with its count; each entry of events points to one through metadata_id and gives its raw timestamp, thread IDs, sequence number, stack ID, any activity IDs and where its payload sits in the file. event_name is null when the file states none, which is usual for Microsoft-Windows-DotNETRuntime events: identify those by provider and event ID. To decode ExceptionThrown version 1 payloads from Microsoft-Windows-DotNETRuntime on the listed page, set max_exception_payload_bytes. Matching events report exception_payload with decoded values or the reason their bytes could not be decoded. All other payloads remain opaque. Stacks are not resolved to methods. loss counts events the recorder dropped, found from gaps in per-thread sequence numbers; a restarted or late-starting number sequence is a diagnostic, not a count. Providers marked sampled report periodic samples, not every occurrence. An event that is absent was not recorded; that does not show it did not happen, because the file does not state which providers, keywords and levels were enabled. recorded_process_id is historical and must not be matched to a running process. Damaged or cut-off files keep every event read before the damage, with partial coverage. Omitted detail uses the agent result budget: returns the full inventory inline when it fits and a summary for larger results when the delivery mode supports it. Detail complete requests the full inventory inline. Detail summary retains it and returns totals, the busiest providers, loss and coverage through inspect_analysis_view. No running process is contacted. The file allowance is 64 MiB. Every event is counted in page.total; at most max_events (20000) are listed per call, starting at offset. Repeat with offset set to page.next_offset for the next events.",
    inputSchema: inspectNetTraceRequestSchema,
    outputSchema: analysisDetailOutputSchemaOf(
      netTraceSchema,
      netTraceSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "List the events recorded in a saved .NET trace",
        input: { path: "/artifacts/app.nettrace" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
