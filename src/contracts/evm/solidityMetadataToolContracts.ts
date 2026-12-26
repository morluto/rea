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
    "Map byte PCs in Solidity bytecode to source spans using a local solc Standard JSON output file. Select the source unit, contract and code kind (creation or deployed). Supply expected_sha256 from a trusted build record to verify the exact compiler output. Without that pin, attributed lines and snippets are candidates with association_unverified status. Each PC reports its instruction, jump marker, modifier depth and original or generated source, or its mapping failure. Lines and snippets require compiler-generated text or a supplied source file matching the compiler metadata. PCs refer to the bytecode in the selected artifact.",
  inputSchema: mapSoliditySourceInputSchema,
  outputSchema: evidenceResultOf(soliditySourceMapReportSchema),
  examples: [
    {
      title: "Map two deployed PCs with a pinned compiler output",
      input: {
        path: "/artifacts/solc-output.json",
        source_unit: "contracts/Vault.sol",
        contract: "Vault",
        code: "deployed",
        expected_sha256:
          "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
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
