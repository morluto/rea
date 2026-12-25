import {
  bamlDocumentSchema,
  inspectBamlInputSchema,
} from "../../domain/managed/baml.js";
import { bamlDocumentSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/bamlDocumentSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const BAML_TOOL_CONTRACTS = [
  {
    name: "inspect_baml",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_baml", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect a local WPF BAML document (compiled XAML, such as a .baml member extracted from <Assembly>.g.resources) without loading WPF, .NET or the document's assemblies. Returns the BAML version, declared assemblies and types, XML namespaces and CLR mappings, x:Class, and the element tree with types, x:Name, dictionary keys, code-behind connection IDs, property values with their converters and markup extensions, bindings with their paths and optional ElementName/Mode/Converter/RelativeSource clauses, correlated event handlers with element metadata, connection ID and class name, and StaticResource/DynamicResource references. WPF's own types and properties are named from a pinned dotnet/wpf table. Binary-serialized geometry and system resource keys are named, not decoded. Malformed, truncated or unsupported streams and exhausted budgets fail without partial success. Omitted detail returns complete Evidence within the agent result budget. Above it, a retaining MCP session that offers inspect_analysis_view returns the retained summary of identity and counts; if the summary exceeds the budget or cannot be retained, the call returns resource_constraint with details.reported_limits.agent_budget.next to page the retained record. Other sessions return complete Evidence within the transport limit. detail complete requests full inline Evidence within that limit. detail summary retains the complete record and returns the summary. inspect_analysis_view kind evidence-json pages the complete record.",
    inputSchema: inspectBamlInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      bamlDocumentSchema,
      bamlDocumentSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Inspect a WPF window's compiled XAML",
        input: { path: "/artifacts/App.g/views/mainwindow.baml" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
