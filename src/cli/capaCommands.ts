import type { Logger } from "pino";

import { createCapaMatchesService } from "../composition/capa.js";
import { CAPA_TOOL_CONTRACTS } from "../contracts/capa/capaToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { inspectWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

/** Report capa capability matches for an operator-selected file, as over MCP. */
export const registerCapaCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(CAPA_TOOL_CONTRACTS, "inspect_capa_matches"),
    {
      description:
        "Report capa capability matches for a local file using the installed capa command",
      positionals: ["path"],
      callerPaths: ["path", "rules_path"],
      fields: {
        path: { description: "Local file to analyze" },
        rules_path: {
          name: "rules_path",
          description: "Local capa rule file or rules directory",
        },
        format: {
          name: "capaFormat",
          description:
            "capa input format, such as pe, elf, dotnet, sc32 or sc64; capa detects it when omitted",
        },
      },
    },
    inspectWithService(
      () => createCapaMatchesService(environment),
      "rea-capa-matches",
    ),
  );
};
