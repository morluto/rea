import type { Logger } from "pino";

import { evmInterfaceModule } from "../composition/evm.js";
import {
  MAP_SOLIDITY_SOURCE_CONTRACT,
  VERIFY_SOLIDITY_METADATA_CONTRACT,
} from "../contracts/evm/solidityMetadataToolContracts.js";
import { registerContractCommand } from "./contractCommand.js";
import { inspectWithService } from "./contractCommandRunners.js";
import { PRODUCER_LIMITS_HELP } from "./producerLimitsOption.js";
import type { CliInstance } from "./types.js";

export const registerEvmCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
): void => {
  const service = evmInterfaceModule.create(environment);
  registerContractCommand(
    cli,
    logger,
    evmInterfaceModule.contract,
    {
      description:
        "Infer interface candidates from explicit local EVM bytecode",
      positionals: ["path", "encoding"],
      callerPaths: ["path"],
      jsonText: ["producer_limits"],
      fields: {
        path: { description: "Local bytecode carrier" },
        encoding: { description: "Selected carrier representation" },
        producer_limits: { description: PRODUCER_LIMITS_HELP },
      },
      omit: {
        detail:
          "One-shot output is complete Evidence; this command has no summary delivery",
      },
    },
    inspectWithService(() => service, "evmole-interface"),
  );
  registerContractCommand(
    cli,
    logger,
    VERIFY_SOLIDITY_METADATA_CONTRACT,
    {
      description:
        "Check a local metadata file against a bytecode metadata commitment",
      positionals: ["path", "encoding", "metadata_path"],
      callerPaths: ["path", "metadata_path"],
      fields: {
        path: { description: "Local bytecode carrier" },
        encoding: { description: "Selected carrier representation" },
        metadata_path: { description: "Local compiler metadata JSON file" },
        max_file_bytes: { description: "Maximum carrier size in bytes" },
        max_metadata_bytes: { description: "Maximum metadata size in bytes" },
      },
    },
    inspectWithService(
      async () =>
        (
          await import("../composition/solidityMetadata.js")
        ).createSolidityMetadataBindingService(),
      "rea-solidity-metadata",
    ),
  );
  registerContractCommand(
    cli,
    logger,
    MAP_SOLIDITY_SOURCE_CONTRACT,
    {
      description:
        "Map bytecode PCs to Solidity source using a compiler output",
      positionals: ["path", "source_unit", "contract", "code"],
      callerPaths: ["path"],
      jsonText: ["sources"],
      fields: {
        path: { description: "Local solc Standard JSON output file" },
        source_unit: { description: "Source unit name under contracts" },
        contract: { description: "Contract name in that source unit" },
        code: { description: "Bytecode to map: creation or deployed" },
        expected_sha256: {
          description:
            "SHA-256 of the exact compiler output from a trusted build record",
        },
        pcs: { description: "Byte PC to map; repeat for more" },
        sources: {
          description:
            'Source files with absolute paths, as JSON (for example [{"name":"A.sol","path":"/abs/A.sol"}])',
        },
        max_artifact_bytes: { description: "Maximum compiler output bytes" },
        max_source_bytes: { description: "Maximum bytes per source file" },
        max_snippet_bytes: { description: "Maximum source bytes shown per PC" },
      },
    },
    inspectWithService(
      async () =>
        (
          await import("../composition/soliditySourceMap.js")
        ).createSoliditySourceMapService(),
      "rea-solidity-source-map",
    ),
  );
};
