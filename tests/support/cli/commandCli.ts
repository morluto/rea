import { createCliShell } from "../../../src/cli/cliShell.js";
import type { CliResultOutput } from "../../../src/cli/cliResultOutput.js";
import {
  cliCommands,
  type CliCommandEntry,
} from "../../../src/cli/commandRegistry.js";
import type { CliInstance } from "../../../src/cli/types.js";

export const createCommandCli = (resultOutput?: CliResultOutput) =>
  createCliShell({
    selectedEnvironment: { NO_UPDATE_NOTIFIER: "1" },
    registrations: [],
    resultOutput,
  });

export const registeredContractDescriptions = (cli: CliInstance) => {
  const entries = cliCommands(cli);
  return {
    commands: [
      ...entries.flatMap(({ source }) =>
        source.kind === "contract" ? [source.description] : [],
      ),
      ...entries.flatMap(({ source }) =>
        source.kind === "routed" ? source.descriptions : [],
      ),
    ],
    documents: entries.flatMap(({ source }) =>
      source.kind === "document" ? [source.description] : [],
    ),
  };
};

export const commandPayload =
  (definition: CliCommandEntry["definition"]) =>
  async ({
    args,
    options,
  }: {
    args: Record<string, unknown>;
    options: Record<string, unknown>;
  }) => {
    const outcome = await definition.run({
      args,
      options,
      structuredOutput: false,
      stdoutIsTerminal: false,
    });
    return outcome.value;
  };
