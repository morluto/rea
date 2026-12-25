import {
  pcapInputSchemas,
  pcapResultSchemas,
} from "../../domain/pcap/pcapAnalysis.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";
import { toolContractMetadata, toolEffects } from "../toolEffects.js";
import {
  analysisDetailSchema,
  analysisDetailOutputSchemaOf,
} from "../analysisDetail.js";
import { pcapCaptureSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/pcapCaptureSummarySchema.js";

export const PCAP_TOOL_CONTRACTS = [
  {
    name: "inspect_pcap_client",
    cli: true,
    ...toolContractMetadata(
      "inspect_pcap_client",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
        writesFilesystem: true,
      }),
    ),
    description:
      "Inspect the caller-selected tshark and capinfos binaries: selected commands, selection sources, and versions. Both tools must be usable. Reads no capture file. REA never installs the Wireshark suite; select binaries with REA_TSHARK_COMMAND and REA_CAPINFOS_COMMAND (absolute) or from PATH.",
    kind: "pcap-provider",
    inputSchema: pcapInputSchemas.inspect_pcap_client,
    outputSchema: evidenceResultOf(pcapResultSchemas.inspect_pcap_client),
    examples: [{ title: "Check the analysis tools", input: {} }],
  },
  {
    name: "inspect_pcap_capture",
    availability: { host: "pcapCapture" },
    cli: true,
    ...toolContractMetadata(
      "inspect_pcap_capture",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
        writesFilesystem: true,
      }),
    ),
    description:
      "Summarize a saved pcap/pcapng snapshot: exact packet count, SHA-256, IP endpoints, DNS questions/addresses, TLS SNI, protocols and HTTP URIs. Use inspect_packet_capture for caller-selected TShark fields or display filters. Omitted detail returns full Evidence within the agent result budget. Above it, a retaining MCP session that offers inspect_analysis_view returns the retained summary; if the summary exceeds the budget or cannot be retained, the call returns resource_constraint with details.reported_limits.agent_budget.next to page the retained record. Other sessions return complete Evidence within the transport limit. detail complete requests full inline Evidence within that limit. detail summary retains the complete Evidence for inspect_analysis_view kind pcap. Unknown DNS attribution and excluded credentials stay explicit. Requires caller-supplied capinfos/tshark and Linux prlimit or Windows Job Objects; never captures live traffic.",
    kind: "pcap-provider",
    inputSchema: pcapInputSchemas.inspect_pcap_capture.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      pcapResultSchemas.inspect_pcap_capture,
      pcapCaptureSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect a capture file",
        input: { path: "/captures/session.pcap" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
