export interface RecordedCliRootCommand {
  readonly name: string;
  readonly positionalArguments?: string | undefined;
  readonly description?: string | undefined;
}

export const recordedCliRootCommands = ():
  | readonly RecordedCliRootCommand[]
  | undefined => undefined;

export const RECORDED_CLI_COMMAND_REGISTRATIONS:
  | Readonly<Record<string, string>>
  | undefined = undefined;

export const RECORDED_CLI_OPTION_VALUE_FLAGS:
  | Readonly<Record<string, readonly string[]>>
  | undefined = undefined;
