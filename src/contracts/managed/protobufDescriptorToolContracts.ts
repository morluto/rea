import {
  protobufDescriptorsSchema,
  recoverProtobufDescriptorsInputSchema,
} from "../../domain/managed/protobufDescriptors.js";
import { protobufDescriptorsSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/protobufDescriptorsSummarySchema.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

/** Static protobuf descriptor recovery is independent of .NET and the protobuf runtime. */
export const PROTOBUF_DESCRIPTOR_TOOL_CONTRACTS = [
  {
    name: "recover_protobuf_descriptors",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("recover_protobuf_descriptors", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Recover the protobuf FileDescriptorProtos a managed assembly embeds, without loading or running it. Google.Protobuf's generated <File>Reflection static constructors concatenate base64 string literals and pass them to System.Convert.FromBase64String; the literals are read from the CIL in order, decoded and kept when they parse as FileDescriptorProtos, byte for byte. Returns each file's package, imports, messages, enums and services with their methods, and a FileDescriptorSet (base64, dependencies first, with the well-known protobuf files they import) for decoding captured gRPC or protobuf payloads. Imports neither recovered nor bundled are named. Decode sites that do not yield a descriptor are listed as rejected. Obfuscated or run-time-built strings are out of reach. Exhausted budgets fail without partial success. Omitted detail returns complete Evidence within the agent result budget and otherwise the retained per-file summary; inspect_analysis_view kind evidence-json pages the complete record.",
    inputSchema: recoverProtobufDescriptorsInputSchema.extend({
      detail: analysisDetailSchema,
    }),
    outputSchema: analysisDetailOutputSchemaOf(
      protobufDescriptorsSchema,
      protobufDescriptorsSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Recover a gRPC client's protobuf descriptors",
        input: { path: "/artifacts/App.Client.dll" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
