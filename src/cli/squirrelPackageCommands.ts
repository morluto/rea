import type { Logger } from "pino";

import { createSquirrelPackageService } from "../composition/squirrelPackage.js";
import { SQUIRREL_PACKAGE_TOOL_CONTRACTS } from "../contracts/squirrel/squirrelPackageToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

/** Inspect operator-selected Squirrel.Windows artifacts through the same shared workflow as MCP. */
export const registerSquirrelPackageCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(SQUIRREL_PACKAGE_TOOL_CONTRACTS, "inspect_squirrel_package"),
    {
      description:
        "Inspect a Squirrel.Windows Setup.exe, .nupkg or RELEASES file without running it",
      positionals: ["path"],
      callerPaths: ["path"],
      evidenceDelivery: true,
      fields: {
        path: {
          description:
            "Local Setup.exe, full or delta .nupkg, or RELEASES file",
        },
      },
    },
    deliverWithService(createSquirrelPackageService, "rea-squirrel-package"),
  );
};
