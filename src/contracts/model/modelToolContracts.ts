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
  requiresActiveTarget: true,
  description:
    'Inspect GGUF v2/v3, safetensors or ONNX Runtime ORT metadata and declarations without loading weights or running inference. Default hash header commits only declarations for GGUF/safetensors; ORT declarations and payloads are interleaved, so both modes read the bounded container while only hash full publishes the full-file SHA-256 and Evidence subject. Tensor shapes/IDs/offsets are observed; textual types and totals are derived, with ambiguous layouts retaining unknown byte lengths. ORT preserves its format version, symbolic graph dimensions, unknown types, operator domains/since-versions and initializer extents; unreadable tables have partial coverage. Metadata arrays are eight-element previews; scalar metadata is complete. Default summary retains complete Evidence; detail complete returns all declarations inline. Optional view selects metadata/tensors/types or ORT inputs/outputs/operators. To page retained tensors, use inspect_analysis_view with source:{kind:"retained-evidence",evidence_id:"<parent_evidence_id>"} and view:{kind:"model-artifact",collection:"tensors",offset:0,limit:32}. No payload interpretation, quality claim, network, external-file read, model runtime or pickle deserialization; one inspection at a time with explicit resource refusals.',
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
