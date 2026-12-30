import { z } from "zod";
import {
  inspectGpuCodeObjectsInputSchema,
  gpuCodeObjectsSchema,
} from "../../domain/gpu/gpuCodeObjects.js";
import {
  gpuCodeObjectsPageViewResultSchema,
  gpuCodeObjectsSummaryViewResultSchema,
} from "../../domain/analysisView/summarySchemas/gpuCodeObjectsSummarySchemas.js";
import type { ToolContract } from "../toolContractTypes.js";
import { toolContractMetadata, evidenceEffects } from "../toolEffects.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";
export const GPU_TOOL_CONTRACTS = [
  {
    name: "inspect_gpu_code_objects",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_gpu_code_objects", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect CUDA/HIP code objects in local ELF/PE, fatbins, CUBIN, PTX or Clang HIP bundles without GPU tools or target execution. The objects view includes DXBC and SPIR-V header candidates in read-only ELF, PE and thin Mach-O sections. Use inspect_artifact for standalone shaders. Inventory hashes the full file. Set analysis to kernels to decode selected targets or object_ids. Supply the inventory expected_sha256 with object_ids. IDs are positional within that digest. Returns distinct PTX/CUBIN/AMDGPU kernel declarations, encoded/decoded provenance and explicit partial/unknown coverage. Unsupported compression retains encoded locations. Default summary retains complete Evidence. Optional view selects targets/objects/kernels or PTX text. Use inspect_analysis_view with kind gpu-code-objects to page retained facts without reopening the file (PTX offsets use UTF-16 units). No SASS disassembly, host-launch correlation or network. Decoded-work/retention limits remain independent of selection.",
    inputSchema: inspectGpuCodeObjectsInputSchema,
    outputSchema: evidenceResultOf(
      z.union([
        gpuCodeObjectsSchema,
        gpuCodeObjectsSummaryViewResultSchema,
        gpuCodeObjectsPageViewResultSchema,
      ]),
    ),
    examples: [
      {
        title: "List embedded GPU targets before selecting payloads",
        input: {
          path: "/artifacts/application.so",
          analysis: "inventory",
          detail: "summary",
          view: { collection: "targets" },
        },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
