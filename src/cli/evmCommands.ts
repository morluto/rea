import type { Logger } from "pino";

import { evmInterfaceModule } from "../composition/evm.js";
import { DECODE_SOLIDITY_ABI_PAYLOAD_CONTRACT } from "../contracts/evm/solidityAbiPayloadToolContracts.js";
import { VERIFY_SOLIDITY_METADATA_CONTRACT } from "../contracts/evm/solidityMetadataToolContracts.js";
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
    DECODE_SOLIDITY_ABI_PAYLOAD_CONTRACT,
    {
      description:
        "Decode local calldata, return data, revert data or an event log with a Solidity ABI",
      positionals: ["abi_path", "path", "encoding", "role"],
      callerPaths: ["abi_path", "path"],
      fields: {
        abi_path: { description: "Local ABI JSON, artifact or solc metadata" },
        path: { description: "Local payload file" },
        encoding: { description: "Selected payload representation" },
        role: { description: "What the payload is" },
        function: {
          description: "Called function's signature, for return_data only",
        },
        topics: {
          description: "Log topic, repeated in order, for event_log only",
        },
        max_abi_bytes: { description: "Maximum ABI file size in bytes" },
        max_file_bytes: { description: "Maximum payload file size in bytes" },
        max_decoded_words: {
          description: "Maximum decoded size in 32-byte words",
        },
      },
    },
    inspectWithService(
      async () =>
        (
          await import("../composition/solidityAbiPayload.js")
        ).createSolidityAbiPayloadService(),
      "rea-solidity-abi-payload",
    ),
  );
};
