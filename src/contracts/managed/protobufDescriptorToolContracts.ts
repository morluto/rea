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

export const PROTOBUF_DESCRIPTOR_TOOL_CONTRACTS = [
  {
    name: "recover_protobuf_descriptors",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("recover_protobuf_descriptors", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Recover embedded protobuf FileDescriptorProtos from a managed assembly without loading or running it. Reads ordered base64 literals passed to System.Convert.FromBase64String in generated Google.Protobuf <File>Reflection constructors. Lists packages, imports, messages, enums, services, methods, missing imports and rejected sites. Returns a base64 FileDescriptorSet with original descriptor bytes, dependencies first and imported well-known types. Obfuscated or runtime-built strings are out of scope. Exceeding an analysis limit fails the operation. Page the full record from a per-file summary with inspect_analysis_view kind evidence-json.",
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
