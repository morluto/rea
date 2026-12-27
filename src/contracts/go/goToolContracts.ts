import {
  goBinarySchema,
  inspectGoBinaryInputSchema,
} from "../../domain/go/goBinary.js";
import type { ToolContract } from "../toolContractTypes.js";
import { toolContractMetadata, evidenceEffects } from "../toolEffects.js";
import { analysisDetailOutputSchemaOf } from "../analysisDetail.js";
import { goBinarySummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/goBinarySummarySchema.js";

export const GO_TOOL_CONTRACTS = [
  {
    name: "inspect_go_binary",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_go_binary", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Read embedded Go compiler, module, dependency/replacement and build-setting metadata from a local ELF, PE or selected Mach-O slice without running it or requiring Go. functions: true reads compiler-declared function names and entry coordinates from named Go 1.20-layout tables in ELF64 little-endian amd64 ET_EXEC images and reports complete or unavailable coverage. include_string_literals: true adds inferred static UTF-8 literals. Source mappings, types and runtime use remain unknown. Missing build info does not prove the image is not Go. Omitted detail returns artifact SHA-256, source ranges and original metadata within the agent result budget. Above it, a retaining MCP session that offers inspect_analysis_view returns the retained summary; if the summary exceeds the budget or cannot be retained, the call returns resource_constraint with details.reported_limits.agent_budget.next to page the retained record. Other sessions return complete Evidence within the transport limit. detail complete requests full inline Evidence within that limit. detail summary retains it for inspect_analysis_view kind go, collections dependencies/settings/string_literals/functions, or kind cyclonedx for one CycloneDX 1.6 document, with parent_evidence_id. Slice ranges remain offsets in the original universal file. Increase only the reported per-call budget and retry the same artifact; it does not raise parser or MCP delivery limits. Malformed/unsupported inputs fail explicitly.",
    inputSchema: inspectGoBinaryInputSchema,
    outputSchema: analysisDetailOutputSchemaOf(
      goBinarySchema,
      goBinarySummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect embedded build provenance",
        input: { path: "/artifacts/application" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
