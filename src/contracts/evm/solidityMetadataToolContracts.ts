import {
  solidityMetadataVerificationSchema,
  verifySolidityMetadataInputSchema,
} from "../../domain/evm/solidityMetadataBinding.js";
import {
  mapSoliditySourceInputSchema,
  soliditySourceMapReportSchema,
} from "../../domain/evm/soliditySourceMapInspection.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";
import type { ToolContract } from "../toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "../toolEffects.js";

export const VERIFY_SOLIDITY_METADATA_CONTRACT = {
  name: "verify_solidity_metadata",
  availability: "standalone",
  cli: true,
  ...toolContractMetadata("verify_solidity_metadata", evidenceEffects),
  kind: "artifact-provider",
  description:
    "Check whether a caller-selected local metadata JSON file is the one committed to by the CBOR trailer of local EVM bytecode (raw or hex). Compares the exact file bytes with an IPFS commitment: match, mismatch or unverified with a reason (no decoded trailer, no or several commitments, Swarm or unrecognized scheme, file too large to hash). Offline: no engine, execution, IPFS/Swarm or source retrieval. A match does not verify source, compilation or deployment.",
  inputSchema: verifySolidityMetadataInputSchema,
  outputSchema: evidenceResultOf(solidityMetadataVerificationSchema),
  examples: [
    {
      title: "Verify a compiler metadata file against runtime bytecode",
      input: {
        path: "/artifacts/runtime.hex",
        encoding: "hex",
        metadata_path: "/artifacts/metadata.json",
      },
    },
  ],
} as const satisfies ToolContract;

export const MAP_SOLIDITY_SOURCE_CONTRACT = {
  name: "map_solidity_source",
  availability: "standalone",
  cli: true,
  ...toolContractMetadata("map_solidity_source", evidenceEffects),
  kind: "artifact-provider",
  description:
    "Map byte PCs in Solidity bytecode to source spans using the source map in a local solc Standard JSON output file. Select the source unit, contract and code kind (creation or deployed). Each PC reports its instruction, jump marker, modifier depth and original or compiler-generated source, or why it has none: compiler_internal, truncated_instruction, not_instruction_start, beyond_map, out_of_range, unknown_source_id, invalid_entry or association_mismatch. Lines and snippets appear only for generated sources and for supplied source files whose bytes match the compiler metadata. Offline: no compilation, execution, chain access or source retrieval. PCs refer to the artifact's bytecode, not to a deployed contract.",
  inputSchema: mapSoliditySourceInputSchema,
  outputSchema: evidenceResultOf(soliditySourceMapReportSchema),
  examples: [
    {
      title: "Map two deployed PCs and show verified source text",
      input: {
        path: "/artifacts/solc-output.json",
        source_unit: "contracts/Vault.sol",
        contract: "Vault",
        code: "deployed",
        pcs: [0, 412],
        sources: [
          { name: "contracts/Vault.sol", path: "/project/contracts/Vault.sol" },
        ],
      },
    },
  ],
} as const satisfies ToolContract;

export const SOLIDITY_SOURCE_MAP_TOOL_CONTRACTS = [
  MAP_SOLIDITY_SOURCE_CONTRACT,
] as const satisfies readonly ToolContract[];

export const SOLIDITY_METADATA_TOOL_CONTRACTS = [
  VERIFY_SOLIDITY_METADATA_CONTRACT,
] as const satisfies readonly ToolContract[];
