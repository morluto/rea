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
      "Inspect local WPF BAML (compiled XAML, including .baml from .g.resources) without loading .NET or assemblies. Lists version, assemblies, types, XML namespaces, CLR mappings, x:Class and the element tree with x:Name, keys, connection IDs, properties, converters, markup extensions, bindings (path, ElementName, Mode, Converter, RelativeSource) and event handlers by element, ID and class, StaticResource and DynamicResource references. Uses pinned dotnet/wpf names. Labels binary geometry and system keys without decoding them. Invalid, cut, unsupported or over-budget streams fail. Summary covers identity and counts. Page with kind evidence-json. See detail on resource_constraint.",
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
