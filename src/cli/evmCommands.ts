import { z } from "zod";

import { cliFailureOutcome } from "../cliLogging.js";
import { evmInterfaceModule } from "../composition/evm.js";
import { INSPECT_EVM_INSTRUCTIONS_CONTRACT } from "../contracts/evm/evmInstructionsToolContracts.js";
import { DECODE_SOLIDITY_ABI_PAYLOAD_CONTRACT } from "../contracts/evm/solidityAbiPayloadToolContracts.js";
import {
  MAP_SOLIDITY_SOURCE_CONTRACT,
  VERIFY_SOLIDITY_METADATA_CONTRACT,
} from "../contracts/evm/solidityMetadataToolContracts.js";
import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { evmEncodingSchema } from "../domain/evm/evmInterface.js";
import { compilerSelectionSchema } from "../domain/evm/solcArtifact.js";
import { registerContractCommand } from "./contractCommand.js";
import {
  deliverWithService,
  inspectWithService,
} from "./contractCommandRunners.js";
import { PRODUCER_LIMITS_HELP } from "./producerLimitsOption.js";
import type { Logger } from "pino";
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
        "Infer interface candidates from explicit local EVM bytecode. solc-json requires --source-unit, --contract-name, and --bytecode-kind together.",
      positionals: ["path"],
      cliOptions: {
        encoding: evmEncodingSchema.describe("Selected carrier representation"),
        sourceUnit: z
          .string()
          .optional()
          .describe("Exact compiler source-unit key for solc-json"),
        contractName: z
          .string()
          .optional()
          .describe("Exact compiler contract key for solc-json"),
        bytecodeKind: compilerSelectionSchema.shape.bytecode_kind
          .optional()
          .describe("Selected compiler bytecode object"),
      },
      cliPositionals: ["encoding"],
      cliOptionDependencies: {
        sourceUnit: ["contractName", "bytecodeKind"],
        contractName: ["sourceUnit", "bytecodeKind"],
        bytecodeKind: ["sourceUnit", "contractName"],
      },
      handlerFields: ["encoding", "compiler_selection"],
      callerPaths: ["path"],
      jsonText: ["producer_limits"],
      fields: {
        path: { description: "Local bytecode or compiler-output carrier" },
        producer_limits: { description: PRODUCER_LIMITS_HELP },
      },
      omit: {
        detail:
          "One-shot output is complete Evidence; this command has no summary delivery",
      },
    },
    async (input, context) => {
      const {
        cliOptions: { encoding, sourceUnit, contractName, bytecodeKind },
      } = context;
      const refused = (
        reason: "invalid_value" | "missing_argument",
        message: string,
      ) =>
        cliFailureOutcome(
          new AnalysisInputError(context.operation, undefined, [
            { path: ["encoding"], reason, message },
          ]),
        );
      const selectors = [sourceUnit, contractName, bytecodeKind] as const;
      const selected = selectors.some((value) => value !== undefined);
      if (encoding !== "solc-json" && selected)
        return refused(
          "invalid_value",
          "Compiler selection options require solc-json encoding.",
        );
      if (
        encoding === "solc-json" &&
        selectors.some((value) => value === undefined)
      )
        return refused(
          "missing_argument",
          "solc-json encoding requires --source-unit, --contract-name, and --bytecode-kind together.",
        );
      return inspectWithService(() => service, "evmole-interface")(
        {
          ...input,
          encoding,
          ...(encoding === "solc-json"
            ? {
                compiler_selection: {
                  source_unit: sourceUnit,
                  contract_name: contractName,
                  bytecode_kind: bytecodeKind,
                },
              }
            : {}),
        },
        context,
      );
    },
  );
  registerContractCommand(
    cli,
    logger,
    INSPECT_EVM_INSTRUCTIONS_CONTRACT,
    {
      description:
        "Disassemble local EVM bytecode and list its basic blocks for one fork",
      positionals: ["path", "encoding", "fork"],
      callerPaths: ["path"],
      evidenceDelivery: true,
      fields: {
        path: { description: "Local bytecode carrier" },
        encoding: { description: "Selected carrier representation" },
        fork: { description: "Ethereum fork whose opcodes apply, or unknown" },
        max_file_bytes: { description: "Maximum carrier size in bytes" },
      },
    },
    deliverWithService(
      async () =>
        (
          await import("../composition/evmInstructions.js")
        ).createEvmInstructionsService(),
      "rea-evm-instructions",
    ),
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
