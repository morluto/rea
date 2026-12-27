import {
  evmProxySchema,
  inspectEvmProxyInputSchema,
} from "../../domain/evm/evmProxy.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const INSPECT_EVM_PROXY_CONTRACT = {
  name: "inspect_evm_proxy",
  availability: "standalone",
  cli: true,
  ...toolContractMetadata("inspect_evm_proxy", evidenceEffects),
  kind: "artifact-provider",
  description:
    "Recognize the standard ERC-1167 minimal proxy clone in explicit local EVM runtime bytecode (raw or hex) and report the embedded implementation address with its decoded-byte range. Optionally interpret caller-recorded ERC-1967 implementation, admin and beacon slot words (omitted is unavailable, not zero) and infer implementation/beacon edges. Optionally supply related accounts to follow those edges within the same chain and block (from a delegated account only its bytecode edge, since it runs with the caller's storage), reporting supplied, not_supplied, no_code (the supplied account has no bytecode), snapshot_mismatch or cycle steps. max_file_bytes bounds each carrier and max_total_bytes all carriers together. Offline: no engine, execution, chain/RPC access or address lookup. Shortened-address clones and other proxy patterns are not inspected, so none_recognized does not show the code is not a proxy.",
  inputSchema: inspectEvmProxyInputSchema,
  outputSchema: evidenceResultOf(evmProxySchema),
  examples: [
    {
      title: "Read the target of a local clone proxy",
      input: { path: "/artifacts/runtime.hex", encoding: "hex" },
    },
  ],
} as const satisfies ToolContract;

export const EVM_PROXY_TOOL_CONTRACTS = [
  INSPECT_EVM_PROXY_CONTRACT,
] as const satisfies readonly ToolContract[];
