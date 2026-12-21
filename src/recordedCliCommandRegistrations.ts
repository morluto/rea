export interface RecordedCommand {
  readonly argumentSuffix: string;
  readonly name: string;
  readonly description?: string | undefined;
}

export const RECORDED_CLI_COMMAND_REGISTRATIONS:
  | Readonly<Record<string, string>>
  | undefined = undefined;

export const RECORDED_CLI_OPTION_VALUE_FLAGS:
  | Readonly<Record<string, readonly string[]>>
  | undefined = undefined;

export const recordedRootHelp: (() => readonly RecordedCommand[]) | undefined =
  undefined;
