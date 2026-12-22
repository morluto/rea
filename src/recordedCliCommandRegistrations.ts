import type { HelpCommandRow } from "./cli/help.js";

export const recordedCliRootCommands = ():
  | readonly HelpCommandRow[]
  | undefined => undefined;

export const RECORDED_CLI_COMMAND_REGISTRATIONS:
  | Readonly<Record<string, string>>
  | undefined = undefined;

export const RECORDED_CLI_OPTION_VALUE_FLAGS:
  | Readonly<Record<string, readonly string[]>>
  | undefined = undefined;
