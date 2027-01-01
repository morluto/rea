import { mcpRegistrationOptionsSchema } from "../contracts/mcpRegistration.js";
import { PRODUCT_IDENTITY } from "../identity.js";

import {
  classifyMcpAddDiscovery,
  type CliGlobalArguments,
} from "../cliBuiltinArguments.js";
import {
  CLI_DOCUMENT_OUTPUT_FORMATS,
  CLI_SINGLE_REPORT_FORMATS,
  readCliOutputArguments,
  structuredOutputRequested,
} from "./cliOutput.js";
import { cliFailurePresentation, renderFailure } from "./outputEnvelope.js";
import { suggestCommand } from "./commandSuggestion.js";
import { unknownCommandReply } from "./unknownCommandReply.js";
import type { CliInstance } from "./types.js";

type ServeOptions = NonNullable<Parameters<CliInstance["serve"]>[1]>;

export const MCP_ADD_GLOBAL_OPTIONS = { formats: CLI_SINGLE_REPORT_FORMATS };

export const mcpAddOutputFormats = (flags: ReadonlySet<string>) => {
  const discovery = classifyMcpAddDiscovery(flags);
  return discovery === "bypass" || discovery === "version"
    ? CLI_DOCUMENT_OUTPUT_FORMATS
    : MCP_ADD_GLOBAL_OPTIONS.formats;
};

export const MCP_SUBCOMMANDS = new Map([
  [
    "add",
    {
      description: "Register as MCP server",
      alias: { command: "c" },
      options: mcpRegistrationOptionsSchema,
      globalOptions: MCP_ADD_GLOBAL_OPTIONS,
    },
  ],
  ["doctor", { description: "Validate MCP server startup and tool listing" }],
]);

const PRECEDING_BUILTIN_FLAGS: ReadonlySet<string> = new Set([
  "--incur-update-check",
  "--update",
  "--llms",
  "--llms-full",
  "--mcp",
]);

export const isMcpRegistrationCommand = (
  global: CliGlobalArguments,
): boolean => {
  const offset = global.command[0] === PRODUCT_IDENTITY.cliBinary ? 1 : 0;
  if (global.command[offset] !== "mcp" || global.command[offset + 1] !== "add")
    return false;
  for (const flag of global.flags)
    if (PRECEDING_BUILTIN_FLAGS.has(flag)) return false;
  return true;
};

export const reportUnknownMcpSubcommand = (
  name: string,
  global: CliGlobalArguments,
  options: ServeOptions,
  stdoutIsTerminal: boolean,
): boolean => {
  const started = performance.now();
  const { arguments: arguments_, command, globalsEnd } = global;
  const [entry, subcommand] = command;
  const outputValues = new Set(global.outputValues.map(({ index }) => index));
  if (
    entry !== "mcp" ||
    !subcommand ||
    global.flags.has("--help") ||
    global.flags.has("-h") ||
    MCP_SUBCOMMANDS.has(subcommand) ||
    arguments_.some(
      (token, index) =>
        index < globalsEnd &&
        !outputValues.has(index) &&
        PRECEDING_BUILTIN_FLAGS.has(token),
    )
  )
    return false;
  const output = readCliOutputArguments(global);
  if (!output.validation.ok) return false;
  const suggestion = output.formatExplicit
    ? [...MCP_SUBCOMMANDS.keys()].find((candidate) =>
        candidate.startsWith(subcommand.toLowerCase()),
      )
    : suggestCommand(subcommand, MCP_SUBCOMMANDS.keys());
  const {
    command: displayCommand,
    cta,
    failure,
  } = unknownCommandReply({
    name,
    scope: ["mcp"],
    global,
    commandIndex: 1,
    suggestion,
  });
  (options.stdout ?? ((value: string) => process.stdout.write(value)))(
    renderFailure(
      failure,
      {
        command: displayCommand,
        duration: `${Math.round(performance.now() - started)}ms`,
      },
      cta,
      cliFailurePresentation(
        output,
        stdoutIsTerminal && !structuredOutputRequested(output),
      ),
      stdoutIsTerminal,
    ),
  );
  if (options.exit !== undefined) options.exit(1);
  else process.exitCode = 1;
  return true;
};
