import { err, ok, type Result } from "./domain/result.js";
import { RECORDED_CLI_COMMAND_VALUED_FLAGS } from "./recordedCliCommandRegistrations.js";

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

export const OUTPUT_SWITCHES: ReadonlySet<string> = new Set([
  "--json",
  "--full-output",
  "--token-count",
  "--timings",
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

export interface CliGlobalArguments {
  readonly arguments: readonly string[];
  readonly command: readonly string[];
  readonly commandIndices: readonly number[];
  readonly flags: ReadonlySet<string>;
  readonly outputValues: readonly {
    readonly flag: string;
    readonly index: number;
  }[];
  readonly timingIndices: readonly number[];
  readonly timings: boolean;
}

export type CliCommandValuedFlags = Readonly<
  Record<string, readonly string[]>
>;

const commandValuedFlags = (
  arguments_: readonly string[],
  recorded: CliCommandValuedFlags | undefined,
): ReadonlySet<string> => {
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (spacedOutputValue(argument, arguments_[index + 1]) !== undefined)
      index += 1;
    else if (!argument.startsWith("-"))
      return new Set(recorded?.[argument] ?? []);
  }
  return new Set();
};

const isValuedFlag = (
  token: string,
  valuedFlags: ReadonlySet<string>,
): boolean =>
  valuedFlags.has(token) ||
  (token.length > 2 &&
    !token.startsWith("--") &&
    valuedFlags.has(`-${token.at(-1)!}`));

const normalizeCliArguments = (
  arguments_: readonly string[],
  valuedFlags: ReadonlySet<string>,
): string[] => {
  const normalized: string[] = [];
  const updates = new Set<number>();
  let rootUpdate = true;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    const valuedValue = arguments_[index + 1];
    if (isValuedFlag(argument, valuedFlags) && valuedValue !== undefined) {
      rootUpdate = false;
      normalized.push(argument, valuedValue);
      index += 1;
      continue;
    }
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
        !OUTPUT_SWITCHES.has(argument) &&
        cliTimingFlagValue(argument) === undefined
      )
        rootUpdate = false;
      normalized.push(argument);
    }
  }
  return rootUpdate && updates.size > 0
    ? ["update", ...normalized.filter((_, index) => !updates.has(index))]
    : normalized;
};

export const parseCliGlobalArguments = (
  arguments_: readonly string[],
  recordedValuedFlags:
    | CliCommandValuedFlags
    | undefined = RECORDED_CLI_COMMAND_VALUED_FLAGS,
): CliGlobalArguments => {
  const valuedFlags = commandValuedFlags(arguments_, recordedValuedFlags);
  const normalized = normalizeCliArguments(arguments_, valuedFlags);
  const command: string[] = [];
  const commandIndices: number[] = [];
  const valuedValuePositions = new Set<number>();
  const flags = new Set<string>();
  const outputValues: { readonly flag: string; readonly index: number }[] = [];
  for (let index = 0; index < normalized.length; index += 1) {
    const argument = normalized[index]!;
    const next = normalized[index + 1];
    if (isValuedFlag(argument, valuedFlags) && next !== undefined) {
      command.push(argument, next);
      commandIndices.push(index, index + 1);
      valuedValuePositions.add(command.length - 1);
      index += 1;
      continue;
    }
    if (
      (CLI_BUILTIN_FLAGS.has(argument) && argument !== "--timings") ||
      (argument === "--version" && (next === undefined || next.startsWith("-")))
    ) {
      flags.add(argument);
      continue;
    }
    if (spacedOutputValue(argument, next) !== undefined) {
      outputValues.push({ flag: argument, index: index + 1 });
      index += 1;
      continue;
    }
    command.push(argument);
    commandIndices.push(index);
  }
  let globalsEnded = false;
  let timings = false;
  const remaining: string[] = [];
  const remainingIndices: number[] = [];
  const timingIndices: number[] = [];
  command.forEach((token, position) => {
    if (valuedValuePositions.has(position)) {
      remaining.push(token);
      remainingIndices.push(commandIndices[position]!);
      return;
    }
    if (token === "--") globalsEnded = true;
    const value = globalsEnded ? undefined : cliTimingFlagValue(token);
    if (value === undefined) {
      remaining.push(token);
      remainingIndices.push(commandIndices[position]!);
      return;
    }
    flags.add(token);
    timings = value;
    timingIndices.push(commandIndices[position]!);
  });
  return {
    arguments: normalized,
    command: remaining,
    commandIndices: remainingIndices,
    flags,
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
  command: CliGlobalArguments["command"],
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
  for (let index = 0; index < command.length; index += 1) {
    const token = command[index]!;
    const flag = token.split("=", 1)[0]!;
    if (flag === "--agent" || flag === "--command" || flag === "-c") {
      const equals = token.indexOf("=");
      const value = equals < 0 ? command[++index] : token.slice(equals + 1);
      if (
        value === undefined ||
        value === "" ||
        (equals < 0 && value.startsWith("-"))
      )
        missing ??= {
          kind: "missing_value",
          flag,
          field: flag === "--agent" ? "agent" : "command",
        };
      if (flag === "--agent" && value) agents.push(value);
      if (flag === "--command" || flag === "-c") commandText = value;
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

export const isProjectScopedAmpRegistration = ({
  command,
  flags,
}: CliGlobalArguments): boolean => {
  if (command[0] !== "mcp" || command[1] !== "add") return false;
  if (classifyMcpAddDiscovery(flags) !== undefined) return false;
  const rest = command.slice(2);
  const { agents, global, validation } = readMcpAddArguments(rest);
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
