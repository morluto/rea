import type { Logger } from "pino";

import { createNpmPackageService } from "../composition/npmPackage.js";
import { NPM_PACKAGE_TOOL_CONTRACTS } from "../contracts/npm/npmPackageToolContracts.js";
import { contractNamed, evidencePath } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

export const registerNpmPackageCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(NPM_PACKAGE_TOOL_CONTRACTS, "inspect_npm_package"),
    evidencePath(
      "Inspect an npm package tarball's install scripts, dependencies and files without installing or network",
      "Local npm package tarball (.tgz)",
    ),
    deliverWithService(createNpmPackageService, "rea-npm-package"),
  );
};
