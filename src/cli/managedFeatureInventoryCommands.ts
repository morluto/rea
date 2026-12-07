import type { Logger } from "pino";

import { createManagedFeatureInventoryService } from "../composition/managedFeatureInventory.js";
import { MANAGED_FEATURE_INVENTORY_TOOL_CONTRACTS } from "../contracts/managed/managedFeatureInventoryToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

/** Inventory operator-selected assemblies through the same workflow as MCP. */
export const registerManagedFeatureInventoryCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(
      MANAGED_FEATURE_INVENTORY_TOOL_CONTRACTS,
      "inventory_managed_features",
    ),
    {
      description:
        "List a managed assembly's enums, enum arguments and GUID literals without loading it",
      positionals: ["path"],
      callerPaths: ["path"],
      evidenceDelivery: true,
      fields: { path: { description: "Local managed PE assembly" } },
    },
    deliverWithService(
      createManagedFeatureInventoryService,
      "rea-managed-feature-inventory",
    ),
  );
};
