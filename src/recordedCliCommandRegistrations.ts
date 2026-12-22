export const recordedCliRootCommands = ():
  | readonly {
      readonly name: string;
      readonly description?: string | undefined;
    }[]
  | undefined => undefined;

export const RECORDED_CLI_COMMAND_REGISTRATIONS:
  | Readonly<Record<string, string>>
  | undefined = undefined;

export const RECORDED_CLI_OPTION_VALUE_FLAGS:
  | Readonly<Record<string, readonly string[]>>
  | undefined = undefined;
