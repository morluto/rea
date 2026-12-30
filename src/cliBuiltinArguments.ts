import { err, ok, type Result } from "./domain/result.js";

export const VALUED_OUTPUT_FLAGS: ReadonlySet<string> = new Set([
  "--format",
  "--filter-output",
  "--columns",
  "--token-limit",
  "--token-offset",
]);

const spacedOutputValue = (
  flag: string,
  next: string | undefined,
): string | undefined => (VALUED_OUTPUT_FLAGS.has(flag) ? next : undefined);

const OUTPUT_SWITCHES: ReadonlySet<string> = new Set([
  "--json",
  "--full-output",
  "--token-count",
  "--no-retain",
]);

export const CLI_BUILTIN_FLAGS: ReadonlySet<string> = new Set([
  "--full-output",
  "--llms",
  "--llms-full",
  "--mcp",
  "--help",
  "-h",
  "--update",
  "--incur-update-check",
  "--schema",
  "--json",
  "--token-count",
  "--timings",
  "--no-retain",
]);

const cliTimingFlagValue = (token: string): boolean | undefined =>
  token === "--timings"
    ? true
    : token === "--no-timings"
      ? false
      : token.startsWith("--timings=")
        ? token.slice("--timings=".length) === "true"
        : undefined;

export const isCliOutputSwitch = (token: string): boolean =>
  OUTPUT_SWITCHES.has(token) || cliTimingFlagValue(token) !== undefined;

export interface CliGlobalArguments {
  readonly arguments: readonly string[];
  readonly globalsEnd: number;
  readonly command: readonly string[];
  readonly commandIndices: readonly number[];
  readonly flags: ReadonlySet<string>;
  readonly outputValues: readonly {
    readonly flag: string;
    readonly index: number;
  }[];
  readonly optionValueIndices: ReadonlySet<number>;
  readonly timingIndices: readonly number[];
  readonly timings: boolean;
}

export type CliOptionValueFlags = (
  command: string,
) => ReadonlySet<string> | undefined;

const takesOptionValue = (token: string, flags: ReadonlySet<string>): boolean =>
  token.startsWith("--")
    ? flags.has(token)
    : token.length >= 2 &&
      token.startsWith("-") &&
      flags.has(`-${token.at(-1)}`);

const optionValuePositions = (
  arguments_: readonly string[],
  valueFlags: CliOptionValueFlags | undefined,
): ReadonlySet<number> => {
  const positions = new Set<number>();
  if (valueFlags === undefined) return positions;
  let flags: ReadonlySet<string> | undefined;
  let commandFound = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (argument === "--") break;
    if (VALUED_OUTPUT_FLAGS.has(argument)) {
      index += 1;
      continue;
    }
    if (!commandFound) {
      if (argument.startsWith("-")) continue;
      commandFound = true;
      flags = valueFlags(argument);
      continue;
    }
    if (
      flags !== undefined &&
      index + 1 < arguments_.length &&
      takesOptionValue(argument, flags)
    ) {
      positions.add(index + 1);
      index += 1;
    }
  }
  return positions;
};

const normalizeCliArguments = (
  arguments_: readonly string[],
  optionValues: ReadonlySet<number>,
): { readonly arguments: string[]; readonly optionValues: Set<number> } => {
  const normalized: string[] = [];
  const values = new Set<number>();
  const updates = new Set<number>();
  let rootUpdate = true;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (optionValues.has(index)) {
      values.add(normalized.length);
      rootUpdate = false;
      normalized.push(argument);
      continue;
    }
    if (argument === "--")
      return {
        arguments: normalized.concat(arguments_.slice(index)),
        optionValues: values,
      };
    const outputValue = spacedOutputValue(argument, arguments_[index + 1]);
    if (outputValue !== undefined) {
      normalized.push(argument, outputValue);
      index += 1;
      continue;
    }
    const separator = argument.indexOf("=");
    const flag = argument.slice(0, separator);
    if (separator >= 0 && VALUED_OUTPUT_FLAGS.has(flag))
      normalized.push(flag, argument.slice(separator + 1));
    else {
      if (argument === "--update") updates.add(normalized.length);
      else if (
        !isCliOutputSwitch(argument) &&
        !VALUED_OUTPUT_FLAGS.has(argument)
      )
        rootUpdate = false;
      normalized.push(argument);
    }
  }
  if (!rootUpdate || updates.size === 0)
    return { arguments: normalized, optionValues: values };
  return {
    arguments: [
      "update",
      ...normalized.filter((_, index) => !updates.has(index)),
    ],
    optionValues: values,
  };
};

export const parseCliGlobalArguments = (
  arguments_: readonly string[],
  valueFlags?: CliOptionValueFlags,
): CliGlobalArguments => {
  const { arguments: normalized, optionValues } = normalizeCliArguments(
    arguments_,
    optionValuePositions(arguments_, valueFlags),
  );
  const command: string[] = [];
  const commandIndices: number[] = [];
  const flags = new Set<string>();
  const outputValues: { readonly flag: string; readonly index: number }[] = [];
  const timingIndices: number[] = [];
  let timings = false;
  let globalsEnd = normalized.length;
  for (let index = 0; index < normalized.length; index += 1) {
    const argument = normalized[index]!;
    const next = normalized[index + 1];
    if (index < globalsEnd && argument === "--" && !optionValues.has(index))
      globalsEnd = index;
    if (index < globalsEnd && !optionValues.has(index)) {
      const timing = cliTimingFlagValue(argument);
      if (timing !== undefined) {
        flags.add(argument);
        timings = timing;
        timingIndices.push(index);
        continue;
      }
      if (
        CLI_BUILTIN_FLAGS.has(argument) ||
        (argument === "--version" &&
          (next === undefined || next.startsWith("-")))
      ) {
        flags.add(argument);
        continue;
      }
      if (spacedOutputValue(argument, next) !== undefined) {
        outputValues.push({ flag: argument, index: index + 1 });
        index += 1;
        continue;
      }
    }
    command.push(argument);
    commandIndices.push(index);
  }
  return {
    arguments: normalized,
    globalsEnd,
    command,
    commandIndices,
    flags,
    optionValueIndices: optionValues,
    outputValues,
    timingIndices,
    timings,
  };
};

type McpAddArgumentError =
  | {
      readonly kind: "missing_value";
      readonly flag: string;
      readonly field: "agent" | "command";
    }
  | { readonly kind: "unexpected_argument"; readonly token: string };

export const readMcpAddArguments = (
  { command, commandIndices }: CliGlobalArguments,
  start: number,
): {
  readonly agents: readonly string[];
  readonly commandText: string | undefined;
  readonly global: boolean;
  readonly validation: Result<void, McpAddArgumentError>;
} => {
  const agents: string[] = [];
  let commandText: string | undefined;
  let global = true;
  let missing: McpAddArgumentError | undefined;
  let unexpected: McpAddArgumentError | undefined;
  for (let index = start; index < command.length; index += 1) {
    const token = command[index]!;
    const flag = token.split("=", 1)[0]!;
    if (flag === "--agent" || flag === "--command" || flag === "-c") {
      const equals = token.indexOf("=");
      const value =
        equals >= 0
          ? token.slice(equals + 1)
          : commandIndices[index + 1] === commandIndices[index]! + 1
            ? command[++index]
            : undefined;
      if (
        value === undefined ||
        value === "" ||
        (equals < 0 && value.startsWith("-"))
      ) {
        missing ??= {
          kind: "missing_value",
          flag,
          field: flag === "--agent" ? "agent" : "command",
        };
        continue;
      }
      if (flag === "--agent") agents.push(value);
      else commandText = value;
    } else if (token === "--no-global") global = false;
    else unexpected ??= { kind: "unexpected_argument", token };
  }
  const failure = missing ?? unexpected;
  return {
    agents,
    commandText,
    global,
    validation: failure === undefined ? ok(undefined) : err(failure),
  };
};

export type McpAddDiscoveryHandling = "bypass" | "version" | "schema";

export const classifyMcpAddDiscovery = (
  flags: ReadonlySet<string>,
): McpAddDiscoveryHandling | undefined => {
  if (
    flags.has("--help") ||
    flags.has("-h") ||
    flags.has("--llms") ||
    flags.has("--llms-full") ||
    flags.has("--mcp") ||
    flags.has("--update") ||
    flags.has("--incur-update-check")
  )
    return "bypass";
  if (flags.has("--version")) return "version";
  if (flags.has("--schema")) return "schema";
  return undefined;
};

export const isProjectScopedAmpRegistration = (
  parsed: CliGlobalArguments,
): boolean => {
  const { command, flags } = parsed;
  if (command[0] !== "mcp" || command[1] !== "add") return false;
  if (classifyMcpAddDiscovery(flags) !== undefined) return false;
  const { agents, global, validation } = readMcpAddArguments(parsed, 2);
  return (
    validation.ok && !global && (agents.length === 0 || agents.includes("amp"))
  );
};

const productionMcpDoctorArguments = (
  arguments_: readonly string[],
):
  | { readonly arguments: readonly string[]; readonly timings: boolean }
  | undefined => {
  const global = parseCliGlobalArguments(arguments_);
  if (
    global.command[0] !== "mcp" ||
    global.command[1] !== "doctor" ||
    global.flags.has("--mcp")
  )
    return undefined;
  const removed = new Set([
    global.commandIndices[0]!,
    global.commandIndices[1]!,
    ...global.timingIndices,
  ]);
  return {
    arguments: global.arguments.filter((_, index) => !removed.has(index)),
    timings: global.timings,
  };
};

const FLAGS = ["--sensitive-value", "--sensitiveValue"] as const;

export const declaredSensitiveValues = (
  command: CliGlobalArguments["command"],
): readonly string[] => {
  const values = new Set<string>();
  for (let index = 0; index < command.length; index += 1) {
    const token = command[index]!;
    const flag = FLAGS.find(
      (candidate) => token === candidate || token.startsWith(`${candidate}=`),
    );
    if (flag === undefined) continue;
    if (token !== flag) values.add(token.slice(flag.length + 1));
    else if (index + 1 < command.length) {
      values.add(command[index + 1]!);
      index += 1;
    }
  }
  values.delete("");
  return [...values];
};
export const CLI_COMPLETION_SHELLS = [
  "bash",
  "zsh",
  "fish",
  "nushell",
] as const;
export const cliCompletionShell = (environment: Readonly<NodeJS.ProcessEnv>) =>
  CLI_COMPLETION_SHELLS.find((shell) => shell === environment.COMPLETE);

type McpHttpCommandProblem =
  | { readonly kind: "help" }
  | { readonly kind: "invalid"; readonly message: string };

export type McpHttpCommand =
  | McpHttpCommandProblem
  | {
      readonly kind: "listen";
      readonly host: string | undefined;
      readonly port: string | undefined;
      readonly allowedHosts: readonly string[];
    };

const invalidMcpHttpCommand = (message: string): McpHttpCommandProblem => ({
  kind: "invalid",
  message,
});

const MCP_HTTP_VALUED_FLAGS: ReadonlySet<string> = new Set([
  "--host",
  "--port",
  "--allowed-hosts",
]);

const MCP_HTTP_HELP_FLAGS: ReadonlySet<string> = new Set(["--help", "-h"]);

const readMcpHttpOption = (argument: string, next: string | undefined) => {
  const separator = argument.indexOf("=");
  return separator === -1
    ? {
        flag: argument,
        inline: false,
        value: next?.startsWith("-") ? undefined : next,
      }
    : {
        flag: argument.slice(0, separator),
        inline: true,
        value: argument.slice(separator + 1),
      };
};

const readMcpHttpCommand = (
  arguments_: readonly string[],
): McpHttpCommand | undefined => {
  let transportFlag: string | undefined;
  const values = new Map<string, string>();
  const allowedHosts: string[] = [];
  let problem: McpHttpCommandProblem | undefined;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (MCP_HTTP_HELP_FLAGS.has(argument)) {
      problem ??= { kind: "help" };
      continue;
    }
    if (argument === "--http") {
      transportFlag = "--http";
      continue;
    }
    const next = arguments_[index + 1];
    const { flag, inline, value } = readMcpHttpOption(argument, next);
    if (MCP_HTTP_VALUED_FLAGS.has(flag)) {
      transportFlag ??= flag;
      if (value === undefined) {
        problem ??= invalidMcpHttpCommand(`Missing value for ${flag}`);
      } else {
        if (flag === "--allowed-hosts") allowedHosts.push(value);
        else values.set(flag, value);
        if (!inline) index += 1;
      }
      continue;
    }
    problem ??= invalidMcpHttpCommand(
      `Unknown mcp --http argument: ${argument}`,
    );
    if (!argument.startsWith("-") || argument === "--") break;
    if (!inline && spacedOutputValue(flag, next) !== undefined) index += 1;
  }
  if (transportFlag === undefined) return undefined;
  if (problem !== undefined) return problem;
  if (transportFlag !== "--http")
    return invalidMcpHttpCommand(`${transportFlag} requires --http`);
  return {
    kind: "listen",
    host: values.get("--host"),
    port: values.get("--port"),
    allowedHosts,
  };
};

type CliEntrypoint =
  | { readonly kind: "cli" | "mcp-stdio" }
  | { readonly kind: "mcp-http"; readonly command: McpHttpCommand }
  | {
      readonly kind: "mcp-doctor";
      readonly arguments: readonly string[];
      readonly timings: boolean;
    };

export const classifyCliEntrypoint = (
  arguments_: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv>,
): CliEntrypoint => {
  if (cliCompletionShell(environment) !== undefined) return { kind: "cli" };
  const entry = arguments_[0];
  if (entry === "mcp" || entry === "--mcp") {
    if (arguments_.length === 1) return { kind: "mcp-stdio" };
    const command = readMcpHttpCommand(arguments_.slice(1));
    if (command !== undefined) return { kind: "mcp-http", command };
  }
  const doctor = productionMcpDoctorArguments(arguments_);
  return doctor === undefined
    ? { kind: "cli" }
    : { kind: "mcp-doctor", ...doctor };
};
