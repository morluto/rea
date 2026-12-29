import { CLI_COMMANDS } from "../contracts/cliCommandNames.js";
import { suggestCommand } from "./commandSuggestion.js";

export const LIFECYCLE_COMMANDS: readonly string[] = [
  CLI_COMMANDS.setup,
  CLI_COMMANDS.doctor,
  CLI_COMMANDS.update,
  CLI_COMMANDS.uninstall,
];

const COMMON_WORDS: ReadonlyMap<string, string> = new Map([
  ["configure", CLI_COMMANDS.setup],
  ["connect", CLI_COMMANDS.setup],
  ["init", CLI_COMMANDS.setup],
  ["initialize", CLI_COMMANDS.setup],
  ["install", CLI_COMMANDS.setup],
  ["start", CLI_COMMANDS.setup],
  ["check", CLI_COMMANDS.doctor],
  ["diagnose", CLI_COMMANDS.doctor],
  ["health", CLI_COMMANDS.doctor],
  ["status", CLI_COMMANDS.doctor],
  ["upgrade", CLI_COMMANDS.update],
  ["delete", CLI_COMMANDS.uninstall],
  ["remove", CLI_COMMANDS.uninstall],
]);

export interface RootCommandSuggestion {
  readonly name: string;
  readonly keepsArguments: boolean;
}

export const suggestRootCommand = (
  input: string,
  candidates: readonly string[],
): RootCommandSuggestion | undefined => {
  const intended = COMMON_WORDS.get(input.toLowerCase());
  if (intended !== undefined && candidates.includes(intended))
    return { name: intended, keepsArguments: false };
  const name = suggestCommand(input, candidates);
  return name === undefined ? undefined : { name, keepsArguments: true };
};
