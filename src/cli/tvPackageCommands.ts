import type { Logger } from "pino";

import { createTvPackageService } from "../composition/tvPackage.js";
import { TV_PACKAGE_TOOL_CONTRACTS } from "../contracts/tvPackage/tvPackageToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

/** Inspect operator-selected Tizen .wgt and webOS .ipk packages through the shared workflow. */
export const registerTvPackageCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(TV_PACKAGE_TOOL_CONTRACTS, "inspect_tizen_package"),
    {
      description:
        "Inspect Samsung Tizen .wgt config.xml, privileges, signatures and ZIP contents without install or network",
      positionals: ["path"],
      callerPaths: ["path"],
      evidenceDelivery: true,
      fields: { path: { description: "Local Samsung Tizen .wgt package" } },
    },
    deliverWithService(() => {
      const service = createTvPackageService();
      return {
        inspect: (input, options) => service.inspectTizen(input, options),
        close: () => service.close(),
      };
    }, "rea-tv-package"),
  );

  registerContractCommand(
    cli,
    logger,
    contractNamed(TV_PACKAGE_TOOL_CONTRACTS, "inspect_webos_package"),
    {
      description:
        "Inspect LG webOS .ipk control metadata, appinfo.json permissions and data archive contents without install or network",
      positionals: ["path"],
      callerPaths: ["path"],
      evidenceDelivery: true,
      fields: { path: { description: "Local LG webOS .ipk package" } },
    },
    deliverWithService(() => {
      const service = createTvPackageService();
      return {
        inspect: (input, options) => service.inspectWebos(input, options),
        close: () => service.close(),
      };
    }, "rea-tv-package"),
  );
};
