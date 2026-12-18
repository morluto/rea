import { z } from "zod";
import type { Logger } from "pino";
import { createShellbagService } from "../composition/shellbags.js";
import { CLI_COMMANDS } from "../cliCommandNames.js";
import { logCliCommand } from "../cliLogging.js";
import type { CliInstance } from "./types.js";
import { withCommandCancellation } from "./commandCancellation.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import { inspectShellbagsInputSchema } from "../domain/shellbags/shellbags.js";

export const registerShellbagCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  const service = createShellbagService();
  cli.command(CLI_COMMANDS.inspectShellbags, {
    description:
      "Inspect an offline NTUSER.DAT or UsrClass.dat hive for bounded ShellBag Evidence",
    args: z.object({
      path: z.string().describe("Local offline registry hive path"),
    }),
    options: z.object({
      hiveKind: inspectShellbagsInputSchema.shape.hiveKind,
      user: z
        .string()
        .min(1)
        .optional()
        .describe("Explicit caller-supplied profile attribution"),
    }),
    run: ({ args, options }) =>
      withCommandCancellation((signal) =>
        logCliCommand(logger, CLI_COMMANDS.inspectShellbags, () =>
          finishAnalysisCommand(
            () =>
              service.inspect(
                {
                  path: absoluteCallerPath(args.path),
                  ...(options.hiveKind === undefined
                    ? {}
                    : { hiveKind: options.hiveKind }),
                  ...(options.user === undefined ? {} : { user: options.user }),
                },
                { signal },
              ),
            service,
            "shellbags",
            "inspect_shellbags",
            signal,
          ),
        ),
      ),
  });
};
