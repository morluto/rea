import { z } from "zod";

import { evmInterfaceModule } from "../composition/evm.js";
import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { evmEncodingSchema } from "../domain/evm/evmInterface.js";
import { compilerSelectionSchema } from "../domain/evm/solcArtifact.js";
import { VERIFY_SOLIDITY_METADATA_CONTRACT } from "../contracts/evm/solidityMetadataToolContracts.js";
import { registerContractCommand } from "./contractCommand.js";
import { inspectWithService } from "./contractCommandRunners.js";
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
    (input, context): Promise<unknown> => {
      const {
        cliOptions: { encoding, sourceUnit, contractName, bytecodeKind },
      } = context;
      const refused = (
        reason: "invalid_value" | "missing_argument",
        message: string,
      ): Promise<ReturnType<typeof projectAnalysisError>> =>
        Promise.resolve(
          projectAnalysisError(
            new AnalysisInputError("inspect_evm_interface", undefined, [
              { path: ["encoding"], reason, message },
            ]),
          ),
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
};
