import type { Logger } from "pino";
import type { DirectAnalysis } from "../composition/directAnalysis.js";
import { MANAGED_TOOL_CONTRACTS } from "../contracts/managed/managedToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { runOnSessionTarget } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

const managedTarget = {
  sessionTarget: { description: "Managed PE executable or assembly path" },
  omit: { path: "The CLI selects the managed target as its first argument" },
} as const;

export const registerManagedInspectionCommands = (
  cli: CliInstance,
  logger: Logger,
  runProviderAnalysis: DirectAnalysis["runProviderAnalysis"],
): void => {
  const run = runOnSessionTarget(runProviderAnalysis, logger);
  registerContractCommand(
    cli,
    logger,
    contractNamed(MANAGED_TOOL_CONTRACTS, "inspect_managed_artifact"),
    {
      description: "Inspect PE/CLI identity without loading target code",
      ...managedTarget,
      evidenceDelivery: true,
    },
    run,
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(MANAGED_TOOL_CONTRACTS, "inspect_managed_members"),
    {
      description:
        "Inspect PE/CLI metadata members, signatures, CIL anchors, and ldstr string literals without loading target code",
      ...managedTarget,
      evidenceDelivery: true,
      fields: {
        type_names: {
          name: "type",
          description:
            "Inspect only members declared by this exact type full name, and the string literals they load, such as System.Threading.Monitor; a nested type is named by its bare name, which selects every nested type of that name (repeatable)",
        },
        pdb_path: { name: "pdb" },
        pdb_embedded: { name: "pdb-embedded" },
      },
    },
    run,
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(MANAGED_TOOL_CONTRACTS, "inspect_managed_native_boundaries"),
    {
      description:
        "Inspect PE/CLI PInvoke and native implementation boundary declarations without loading target code",
      ...managedTarget,
    },
    run,
  );
};
