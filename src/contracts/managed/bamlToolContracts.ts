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

/** Static WPF BAML inspection is independent of WPF, .NET and native-analysis providers. */
export const BAML_TOOL_CONTRACTS = [
  {
    name: "inspect_baml",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_baml", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect a local WPF BAML document (compiled XAML, such as a .baml member extracted from <Assembly>.g.resources) without loading WPF, .NET or the document's assemblies. Returns the BAML version, declared assemblies and types, XML namespaces and CLR mappings, x:Class, and the element tree with types, x:Name, dictionary keys, code-behind connection IDs, property values with their converters and markup extensions, bindings with their paths and StaticResource/DynamicResource references. WPF's own types and properties are named from a pinned dotnet/wpf table. Binary-serialized geometry and system resource keys are named, not decoded. Malformed, truncated or unsupported streams and exhausted budgets fail without partial success. Omitted detail returns complete Evidence within the agent result budget and otherwise the retained summary of identity and counts; inspect_analysis_view kind evidence-json pages the complete record.",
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
