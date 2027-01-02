import { inspectModelArtifactInputSchema } from "../../domain/model/modelArtifactQuery.js";
import { z } from "zod";
import { modelArtifactSchema } from "../../domain/model/modelArtifact.js";
import {
  modelArtifactPageViewResultSchema,
  modelArtifactSummaryViewResultSchema,
} from "../../domain/analysisView/summarySchemas/modelArtifactSummarySchemas.js";
import type { ToolContract } from "../toolContractTypes.js";
import { toolContractMetadata, evidenceEffects } from "../toolEffects.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";

export const INSPECT_MODEL_ARTIFACT_CONTRACT = {
  name: "inspect_model_artifact",
  availability: "standalone",
  cli: true,
  ...toolContractMetadata("inspect_model_artifact", evidenceEffects),
  kind: "artifact-provider",
  description:
    'Inspect GGUF v2/v3, safetensors, safetensors shard indexes, PyTorch checkpoint (ZIP or legacy torch.save), ONNX (.onnx ModelProto) or protocol 2-5 pickle declarations without loading weights, unpickling or running inference. Default hash header commits only to declarations (for PyTorch ZIP, data.pkl; for ONNX, declaration bytes excluding skipped initializer weight payloads): full-file SHA-256 and Evidence subject remain unknown; hash full streams every byte for file identity. Tensor shapes/IDs/offsets are observed; textual types and totals are derived, with ambiguous layouts retaining unknown byte lengths. Pickles are walked statically: pickle.references lists every GLOBAL/STACK_GLOBAL/INST/OBJ/REDUCE/NEWOBJ/BUILD/EXT with its offset and whether it is on the tensor-rebuild allow-list; nothing is imported or called. max_pickle_opcodes and max_pickle_memo_entries bound the walk. Shard indexes expose weight_map and shard counts in metadata without opening shards. ONNX models expose opsets, inputs, outputs, operator counts, metadata_props, inline raw_data offsets and external_data declarations without opening external files. Metadata arrays are eight-element previews; scalar metadata is complete. Default summary retains complete Evidence; detail complete returns all declarations inline. Optional view selects metadata/tensors/types. To page retained tensors, use inspect_analysis_view with source:{kind:"retained-evidence",evidence_id:"<parent_evidence_id>"} and view:{kind:"model-artifact",collection:"tensors",offset:0,limit:32}. No payload inspection, quality claim, network or model runtime; one inspection at a time with explicit resource refusals.',
  inputSchema: inspectModelArtifactInputSchema,
  outputSchema: evidenceResultOf(
    z.union([
      modelArtifactSchema,
      modelArtifactSummaryViewResultSchema,
      modelArtifactPageViewResultSchema,
    ]),
  ),
  examples: [
    {
      title: "Read model declarations without reading weights",
      input: {
        path: "/artifacts/model.gguf",
        hash: "header",
        detail: "summary",
      },
    },
  ],
} as const satisfies ToolContract;

export const MODEL_TOOL_CONTRACTS = [INSPECT_MODEL_ARTIFACT_CONTRACT] as const;
