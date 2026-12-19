import {
  inspectEvmInterfaceInputSchema,
  evmInterfaceSchema,
} from "../../domain/evm/evmInterface.js";
import type { ToolContract } from "../toolContractTypes.js";
import { toolContractMetadata, toolEffects } from "../toolEffects.js";
import {
  analysisDetailSchema,
  analysisDetailOutputSchemaOf,
} from "../analysisDetail.js";
import { evmInterfaceSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/evmInterfaceSummarySchema.js";

const evmInterfaceInspectionInputSchema = inspectEvmInterfaceInputSchema.extend(
  {
    detail: analysisDetailSchema,
  },
);

export const INSPECT_EVM_INTERFACE_CONTRACT = {
  name: "inspect_evm_interface",
  availability: { host: "evmInterface" },
  cli: true,
  ...toolContractMetadata(
    "inspect_evm_interface",
    toolEffects({
      mutatesSession: true,
      writesFilesystem: true,
      launchesProcess: true,
    }),
  ),
  kind: "artifact-provider",
  description:
    "Infer interface candidates from explicit local flat EVM bytecode using the bundled EVMole WASM engine. Select raw or hex encoding. Linux x64 profile; EOF-style EF00 containers are unsupported. Returns selectors, offsets, arguments and mutability candidates, not verified deployment or runtime behavior. Bytecode kind, hardfork and discovery completeness stay unknown. Omitted detail returns the complete inspection inline within the agent result budget. On MCP an over-budget result becomes a summary when the session retains Evidence and offers inspect_analysis_view; detail complete requests the complete inspection inline. detail summary retains it for inspect_analysis_view kind evm, facets functions/bytecode_hex/stdout/stderr, via parent_evidence_id. timeout_ms and producer_limits are independent of each other and worker heap; tighter inherited limits still apply. No target execution, chain/RPC access, signature lookup, wallet action or broadcast.",
  inputSchema: evmInterfaceInspectionInputSchema,
  outputSchema: analysisDetailOutputSchemaOf(
    evmInterfaceSchema,
    evmInterfaceSummaryViewResultSchema,
  ),
  examples: [
    {
      title: "Inspect a local runtime bytecode hex carrier",
      input: { path: "/artifacts/runtime.hex", encoding: "hex" },
    },
    {
      title: "Read every inferred interface candidate without bytecode text",
      input: {
        path: "/artifacts/runtime.hex",
        encoding: "hex",
        detail: "summary",
      },
    },
  ],
} as const satisfies ToolContract;

export const EVM_TOOL_CONTRACTS = [
  INSPECT_EVM_INTERFACE_CONTRACT,
] as const satisfies readonly ToolContract[];
