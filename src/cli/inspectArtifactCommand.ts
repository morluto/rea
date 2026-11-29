import type { Logger } from "pino";

import type { DirectAnalysis } from "../composition/directAnalysis.js";
import { INSPECT_ARTIFACT_TOOL_CONTRACT } from "../contracts/inspectArtifactToolContract.js";
import { artifactFields, artifactTarget } from "./artifactCommandOptions.js";
import { registerContractCommand } from "./contractCommand.js";
import { runOnSessionTarget } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

export const registerInspectArtifactCommand = (
  cli: CliInstance,
  logger: Logger,
  runProviderAnalysis: DirectAnalysis["runProviderAnalysis"],
): void => {
  registerContractCommand(
    cli,
    logger,
    INSPECT_ARTIFACT_TOOL_CONTRACT,
    {
      description:
        "Inspect one artifact and return all available observations and next probes",
      sessionTarget: artifactTarget,
      jsonText: ["artifact_limits"],
      fields: artifactFields,
      omit: { path: "The positional target is the selected file or directory" },
      evidenceDelivery: true,
    },
    runOnSessionTarget(runProviderAnalysis, logger),
  );
};
