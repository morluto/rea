import { z } from "zod";

import {
  CLI_BUILTIN_FLAGS,
  CLI_COMPLETION_SHELLS,
  cliCompletionShell,
  isCliOutputSwitch,
  VALUED_OUTPUT_FLAGS,
  type CliGlobalArguments,
} from "../cliBuiltinArguments.js";
import {
  CLI_DOCUMENT_OUTPUT_FORMATS,
  CLI_OUTPUT_FORMATS,
  discoveryDocumentFlag,
  isTableFormat,
  readCliOutputArguments,
} from "./cliOutput.js";
import {
  bashCompletionInput,
  completeWords,
  completionScript,
  formatCompletions,
  ZSH_FILE_FALLBACK_MARKER,
  type CompletionCommand,
} from "./completionProtocol.js";
import type { RecordedCliRootCommand } from "../recordedCliCommandRegistrations.js";
import { parseCliArgv, parseRegisteredCliArguments } from "./argvParser.js";
import {
  cliCommand,
  cliCommands,
  reportFormatsFor,
} from "./commandRegistry.js";
import { COMPLETIONS_DESCRIPTION, MCP_GROUP_DESCRIPTION } from "./discovery.js";
import {
  isMcpRegistrationCommand,
  mcpAddOutputFormats,
  MCP_SUBCOMMANDS,
} from "./mcpBuiltinCommands.js";
import type { CliCompletionInput, CliInstance } from "./types.js";
import { MCP_DOCTOR_ALIAS, MCP_DOCTOR_OPTIONS } from "./mcpDoctorOptions.js";

type ServeOptions = NonNullable<Parameters<CliInstance["serve"]>[1]>;
const ROOT_FLAGS = new Set(["--mcp", "--update", "--version"]);

export const completionHelpNote = (
  global: CliGlobalArguments,
): string | undefined => {
  const words =
    global.command[0] === "rea" ? global.command.slice(1) : global.command;
  if (words[0] !== "completions") return undefined;
  const rest = words.slice(1);
  if (
    rest.length > 1 ||
    (rest.length === 1 &&
      !CLI_COMPLETION_SHELLS.includes(
        rest[0] as (typeof CLI_COMPLETION_SHELLS)[number],
      ))
  )
    return undefined;
  const { flags } = global;
  if (
    [
      "--schema",
      "--llms",
      "--llms-full",
      "--mcp",
      "--update",
      "--version",
    ].some((flag) => flags.has(flag))
  )
    return undefined;
  if (rest.length > 0 && !flags.has("--help") && !flags.has("-h"))
    return undefined;
  return "Zsh: initialize completion with `autoload -Uz compinit; compinit` before evaluating the zsh hook. If your shell already runs compinit, place the hook after it.\n";
};

const completionFormats = (cli: CliInstance, global: CliGlobalArguments) => {
  const { command, flags } = global;
  if (isMcpRegistrationCommand(global)) return mcpAddOutputFormats(flags);
  if (flags.has("--version") || discoveryDocumentFlag(flags) !== undefined)
    return CLI_DOCUMENT_OUTPUT_FORMATS;
  if (command[0] === "mcp")
    return (
      MCP_SUBCOMMANDS.get(command[1] ?? "")?.globalOptions?.formats ??
      CLI_OUTPUT_FORMATS
    );
  const entry = cliCommand(cli, command[0] ?? "");
  if (entry === undefined) return CLI_OUTPUT_FORMATS;
  const { definition } = entry;
  if (typeof definition.reportFormats !== "function")
    return definition.reportFormats ?? CLI_OUTPUT_FORMATS;
  const argv = command.slice(1);
  if (
    argv.at(-1) === "--format" &&
    !global.optionValueIndices.has(global.commandIndices.at(-1)!)
  )
    argv.pop();
  const parsed = parseCliArgv(argv, definition);
  return (
    reportFormatsFor(
      definition,
      parsed.ok ? parsed.value.options : undefined,
    ) ?? CLI_OUTPUT_FORMATS
  );
};

const standardGlobals = (
  cli: CliInstance,
  global: CliGlobalArguments,
): z.ZodObject => {
  const root = global.command.length === 0;
  const formats = completionFormats(cli, global);
  const format = z.enum(formats).optional();
  const tables = formats.some(isTableFormat);
  const valued = [...VALUED_OUTPUT_FLAGS].filter(
    (flag) => tables || flag !== "--columns",
  );
  return z.object(
    Object.fromEntries([
      ...valued.map(
        (flag) =>
          [
            flag.slice(2),
            flag === "--format" ? format : z.string().optional(),
          ] as const,
      ),
      ...[...CLI_BUILTIN_FLAGS]
        .filter(
          (flag) =>
            flag.startsWith("--") &&
            flag !== "--incur-update-check" &&
            (root || !ROOT_FLAGS.has(flag)),
        )
        .map((flag) => [flag.slice(2), z.boolean().optional()] as const),
      ...(root ? [["version", z.boolean().optional()] as const] : []),
    ]),
  );
};

const completionCommands = (
  cli: CliInstance,
  rootCompletions?: readonly RecordedCliRootCommand[],
): ReadonlyMap<string, CompletionCommand> => {
  const commands = new Map<string, CompletionCommand>(
    rootCompletions?.map(
      ({ name, description }) => [name, { description }] as const,
    ) ??
      cliCommands(cli).map(({ name, definition }) => [
        name,
        {
          description: definition.description,
          options: definition.options,
          alias: definition.alias,
        },
      ]),
  );
  commands.set("mcp", {
    _group: true,
    description: MCP_GROUP_DESCRIPTION,
    commands: MCP_SUBCOMMANDS,
  });
  commands.set("completions", {
    _group: true,
    description: COMPLETIONS_DESCRIPTION,
    commands: new Map(CLI_COMPLETION_SHELLS.map((shell) => [shell, {}])),
  });
  return commands;
};

export const readCliCompletionInput = (
  arguments_: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv>,
): CliCompletionInput => {
  const separator = arguments_.indexOf("--");
  const words = separator < 0 ? arguments_ : arguments_.slice(separator + 1);
  if (words.length === 0) return { kind: "script" };
  const cursor = environment._COMPLETE_INDEX;
  if (cursor !== undefined && !/^[0-9]+$/u.test(cursor))
    return { kind: "silent" };
  const index = Number(cursor ?? words.length - 1);
  if (!Number.isSafeInteger(index) || index < 0 || index > words.length)
    return { kind: "silent" };
  const bashLine = environment._COMPLETE_BASH_LINE;
  const bashFragment = environment._COMPLETE_BASH_FRAGMENT;
  const bash =
    environment.COMPLETE === "bash" && bashLine && bashFragment !== undefined
      ? bashCompletionInput(words, index, bashLine, bashFragment)
      : undefined;
  return {
    kind: "words",
    before: bash?.before ?? words.slice(1, index),
    current: bash?.current ?? words[index] ?? "",
    prefixLength: bash?.replacementPrefix.length ?? 0,
  };
};

export const createCliCompletions = (
  cli: CliInstance,
  environment: Readonly<NodeJS.ProcessEnv>,
  rootCompletions?: readonly RecordedCliRootCommand[],
): {
  complete(arguments_: readonly string[], options: ServeOptions): boolean;
  writeScript(global: CliGlobalArguments, options: ServeOptions): boolean;
} => {
  const script = (shell: (typeof CLI_COMPLETION_SHELLS)[number]) =>
    completionScript(shell, cli.name);
  const writer = (options: ServeOptions) =>
    options.stdout ?? ((text: string) => process.stdout.write(text));
  const complete = (
    arguments_: readonly string[],
    options: ServeOptions,
  ): boolean => {
    const shell = cliCompletionShell(environment);
    if (shell === undefined) return false;
    const write = writer(options);
    const request =
      options.completion ?? readCliCompletionInput(arguments_, environment);
    if (request.kind === "silent") return true;
    if (request.kind === "script") {
      write(script(shell));
      return true;
    }
    const { current, prefixLength } = request;
    const global = parseRegisteredCliArguments(cli, request.before);
    const { command: before, commandIndices, optionValueIndices } = global;
    const isValue = (index: number) =>
      optionValueIndices.has(commandIndices[index]!);
    if (before.some((word, index) => word === "--" && !isValue(index))) {
      if (shell === "nushell") write("null");
      else if (
        shell === "zsh" &&
        environment._COMPLETE_ZSH_FILE_FALLBACK === "1"
      )
        write(ZSH_FILE_FALLBACK_MARKER);
      return true;
    }
    const previousIsValue = before.length > 0 && isValue(before.length - 1);
    const previous = before.at(-1);
    const inlineOutputValue =
      current.startsWith("--") &&
      current.includes("=") &&
      !previousIsValue &&
      previous !== undefined &&
      VALUED_OUTPUT_FLAGS.has(previous);
    const input = [cli.name, ...before, current];
    const doctor = before[0] === "mcp" && before[1] === "doctor";
    const candidates =
      inlineOutputValue || (previousIsValue && !current.startsWith("-"))
        ? []
        : completeWords(
            completionCommands(cli, rootCompletions),
            input,
            input.length - 1,
            {
              schema: doctor
                ? MCP_DOCTOR_OPTIONS.extend({ timings: z.boolean().optional() })
                : standardGlobals(cli, global),
              alias: doctor ? MCP_DOCTOR_ALIAS : { help: "h" },
            },
          );
    const result = formatCompletions(
      shell,
      prefixLength === 0
        ? candidates
        : candidates.map((candidate) => ({
            ...candidate,
            value: candidate.value.slice(prefixLength),
          })),
    );
    if (result !== "") write(result);
    return true;
  };
  const writeScript = (
    global: CliGlobalArguments,
    options: ServeOptions,
  ): boolean => {
    const { command } = global;
    const offset = command[0] === cli.name ? 1 : 0;
    const selected = CLI_COMPLETION_SHELLS.find(
      (value) => value === command[offset + 1],
    );
    if (
      command[offset] !== "completions" ||
      selected === undefined ||
      command.length !== offset + 2
    )
      return false;
    for (const flag of global.flags)
      if (
        CLI_BUILTIN_FLAGS.has(flag) &&
        flag !== "--schema" &&
        !isCliOutputSwitch(flag)
      )
        return false;
    if (!readCliOutputArguments(global).validation.ok) return false;
    writer(options)(`${script(selected)}\n`);
    return true;
  };
  return { complete, writeScript };
};
