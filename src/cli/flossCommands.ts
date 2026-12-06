import type { Logger } from "pino";

import { createFlossStringsService } from "../composition/floss.js";
import { FLOSS_TOOL_CONTRACTS } from "../contracts/floss/flossToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { inspectWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

/** Recover FLOSS strings for an operator-selected file, as over MCP. */
export const registerFlossCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(FLOSS_TOOL_CONTRACTS, "inspect_floss_strings"),
    {
      description:
        "Recover stack, tight and decoded strings from a local file using the installed FLOSS command",
      positionals: ["path"],
      callerPaths: ["path"],
      fields: {
        path: { description: "Local file to analyze" },
        // --format is the global output flag, as for inspect-artifact.
        format: {
          name: "target-format",
          description:
            "Input format passed as FLOSS -f (sc32 or sc64 select raw shellcode); omitted, FLOSS detects it",
        },
      },
    },
    inspectWithService(
      () => createFlossStringsService(environment),
      "rea-floss-strings",
    ),
  );
};
