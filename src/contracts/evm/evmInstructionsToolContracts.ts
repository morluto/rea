import { evmInstructionsSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/evmInstructionsSummarySchema.js";
import {
  evmInstructionsSchema,
  inspectEvmInstructionsInputSchema,
} from "../../domain/evm/evmInstructions.js";
import {
  analysisDetailOutputSchemaOf,
  analysisDetailSchema,
} from "../analysisDetail.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const INSPECT_EVM_INSTRUCTIONS_CONTRACT = {
  name: "inspect_evm_instructions",
  availability: "standalone",
  cli: true,
  ...toolContractMetadata("inspect_evm_instructions", evidenceEffects),
  kind: "artifact-provider",
  description:
    "Disassemble local legacy EVM bytecode (raw or hex) for a selected Ethereum fork and list its basic blocks. Reports byte PCs, PUSH immediate spans, valid JUMPDESTs and jump edges: direct (a PUSH directly before the jump), invalid_target or unresolved. fork is required; use unknown when it is not established. EOF (EF00) containers are unsupported. Offline: no execution, chain access or decompilation, and reachability is not established. detail summary, or an automatic summary over the agent result budget, retains the complete Evidence for inspect_analysis_view kind evm-instructions (collections instructions, blocks; start_pc seeks to a byte position).",
  inputSchema: inspectEvmInstructionsInputSchema.extend({
    detail: analysisDetailSchema,
  }),
  outputSchema: analysisDetailOutputSchemaOf(
    evmInstructionsSchema,
    evmInstructionsSummaryViewResultSchema,
  ),
  examples: [
    {
      title: "Disassemble runtime bytecode compiled for Cancun",
      input: {
        path: "/artifacts/runtime.hex",
        encoding: "hex",
        fork: "cancun",
      },
    },
  ],
} as const satisfies ToolContract;

export const EVM_INSTRUCTIONS_TOOL_CONTRACTS = [
  INSPECT_EVM_INSTRUCTIONS_CONTRACT,
] as const satisfies readonly ToolContract[];
