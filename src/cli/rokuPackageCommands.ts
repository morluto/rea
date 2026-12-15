import type { Logger } from "pino";

import { createRokuPackageService } from "../composition/rokuPackage.js";
import { ROKU_PACKAGE_TOOL_CONTRACTS } from "../contracts/roku/rokuPackageToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

/** Inspect operator-selected Roku developer packages through the same shared workflow as MCP. */
export const registerRokuPackageCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(ROKU_PACKAGE_TOOL_CONTRACTS, "inspect_roku_package"),
    {
      description:
        "Inspect a Roku developer package manifest, SceneGraph components and BrightScript without a device",
      positionals: ["path"],
      callerPaths: ["path"],
      evidenceDelivery: true,
      fields: { path: { description: "Local Roku developer package ZIP" } },
    },
    deliverWithService(
      () => createRokuPackageService(environment),
      "rea-roku-package",
    ),
  );
};
