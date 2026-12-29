import type { Logger } from "pino";
import type { CliInstance } from "./types.js";
import { API_CONTRACT_TOOL_CONTRACTS } from "../contracts/apiContractToolContracts.js";
import {
  API_CONTRACT_OPERATION as operation,
  API_CONTRACT_PROVIDER,
} from "../domain/apiContract/apiContract.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import {
  deliverWithService,
  createArtifactInspectionService,
} from "./contractCommandRunners.js";

export const registerApiContractCommand = (
  cli: CliInstance,
  logger: Logger,
): void =>
  registerContractCommand(
    cli,
    logger,
    contractNamed(API_CONTRACT_TOOL_CONTRACTS, operation),
    {
      description:
        "Inspect local OpenAPI JSON/YAML, GraphQL SDL or GraphQL introspection JSON declarations and field bindings offline",
      positionals: ["path"],
      callerPaths: ["path", "operations_path"],
      evidenceDelivery: true,
      viewDelivery: { invalidJson: "view must be valid JSON" },
      fields: {
        path: {
          description:
            "Local OpenAPI JSON/YAML, GraphQL SDL or GraphQL introspection JSON path",
        },
        format: {
          name: "contractFormat",
          description:
            "Input API contract syntax: OpenAPI JSON, OpenAPI YAML, GraphQL SDL, or GraphQL introspection JSON",
        },
        operations_path: {
          description:
            "Local operation/fragment document, only with --contract-format graphql-sdl or graphql-introspection-json",
        },
        max_fact_bytes: {
          description:
            "Maximum estimated retained-fact bytes (default 32 MiB, up to 128 MiB)",
        },
        view: {
          description:
            "JSON api-contract or graphql-contract page; requires --detail summary and --evidence_output",
        },
      },
    },
    deliverWithService(createApiContractService, API_CONTRACT_PROVIDER.id),
  );

const createApiContractService = () =>
  createArtifactInspectionService(
    API_CONTRACT_PROVIDER,
    operation,
    async (input, resources, signal) => {
      const { inspectApiContractEvidence } =
        await import("../application/apiContract/ApiContractService.js");
      return inspectApiContractEvidence(input, resources, { signal });
    },
  );
