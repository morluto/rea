import type { Logger } from "pino";

import { createBamlService } from "../composition/baml.js";
import { BAML_TOOL_CONTRACTS } from "../contracts/managed/bamlToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

/** Inspect operator-selected BAML documents through the same shared workflow as MCP. */
export const registerBamlCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(BAML_TOOL_CONTRACTS, "inspect_baml"),
    {
      description:
        "Inspect a WPF BAML document's element tree, bindings and resource references without loading WPF",
      positionals: ["path"],
      callerPaths: ["path"],
      evidenceDelivery: true,
      fields: { path: { description: "Local .baml file" } },
    },
    deliverWithService(createBamlService, "rea-baml"),
  );
};
