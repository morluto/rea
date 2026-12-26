import {
  ABI_PAYLOAD_ROLE_RULES,
  decodeSolidityAbiPayloadInputSchema,
  solidityAbiPayloadSchema,
} from "../../domain/evm/solidityAbiPayload.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const DECODE_SOLIDITY_ABI_PAYLOAD_CONTRACT = {
  name: "decode_solidity_abi_payload",
  availability: "standalone",
  cli: true,
  ...toolContractMetadata("decode_solidity_abi_payload", evidenceEffects),
  kind: "artifact-provider",
  description: `Decode local EVM calldata, return data, revert data or one event log with a caller-selected Solidity ABI. Returns every matching ABI entry (match none, unique or ambiguous) with exact integers, raw bytes and payload byte ranges; malformed values, unknown selectors and custom errors stay explicit. Error(string) and Panic(uint256) need no ABI entry. ${ABI_PAYLOAD_ROLE_RULES} Offline: no signature database, RPC, wallet or execution, and the ABI is not checked against bytecode.`,
  inputSchema: decodeSolidityAbiPayloadInputSchema,
  outputSchema: evidenceResultOf(solidityAbiPayloadSchema),
  examples: [
    {
      title: "Decode revert data with a contract artifact",
      input: {
        abi_path: "/artifacts/Token.json",
        path: "/artifacts/revert.hex",
        encoding: "hex",
        role: "revert_data",
      },
    },
    {
      title: "Decode an event log",
      input: {
        abi_path: "/artifacts/Token.json",
        path: "/artifacts/log-data.hex",
        encoding: "hex",
        role: "event_log",
        topics: [
          "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
          "0x0000000000000000000000000000000000000000000000000000000000000001",
          "0x0000000000000000000000000000000000000000000000000000000000000002",
        ],
      },
    },
  ],
} as const satisfies ToolContract;

export const SOLIDITY_ABI_PAYLOAD_TOOL_CONTRACTS = [
  DECODE_SOLIDITY_ABI_PAYLOAD_CONTRACT,
] as const satisfies readonly ToolContract[];
