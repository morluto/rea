import { z } from "zod";

import {
  CLI_COMPLETION_SHELLS,
  declaredSensitiveValues,
  type CliGlobalArguments,
} from "../cliBuiltinArguments.js";
import { redactExplicitText } from "../domain/explicitSensitiveValues.js";
import {
  CLI_DOCUMENT_OUTPUT_FORMATS,
  readCliOutputArguments,
  structuredOutputRequested,
  renderCliDocument,
  renderCliOutputArgumentError,
  type CliOutputFormat,
  type ParsedCliOutputArguments,
} from "./cliOutput.js";
import { formatCliOutput } from "./cliOutputFormatter.js";
import { applyCliOutputFilter, resolveOutputFilter } from "./outputFilter.js";
import { estimateTokenCount } from "tokenx";
import { jsonLinesErrorRecord } from "./jsonLines.js";
import { formatTokenWindow } from "./tokenWindow.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import {
  commandSchemaDocument,
  llmsContent,
  type LlmsSource,
} from "./commandManifests.js";
import { cliCommand, cliCommands } from "./commandRegistry.js";
import {
  LIFECYCLE_COMMANDS,
  suggestRootCommand,
} from "./rootCommandSuggestion.js";
import { cliInvocation } from "../application/ClientRegistrationIdentity.js";
import { unknownCommandReply } from "./unknownCommandReply.js";
import { cliFailurePresentation, renderFailure } from "./outputEnvelope.js";
import {
  availableUpdate,
  refreshUpdateCache,
  UPDATE_CHECK_FLAG,
  updateNoticeCta,
  type UpdateEnvironment,
} from "./updateNotice.js";
import {
  CLI_CUSTOM_GLOBAL_OPTIONS,
  commandGlobalOptions,
  formatCommandHelp,
  formatCommandListHelp,
  formatRegisteredCommandHelp,
  type HelpCommandRow,
} from "./help.js";
import { MCP_SUBCOMMANDS } from "./mcpBuiltinCommands.js";
import {
  recordedCliRootCommands,
  type RecordedCliRootCommand,
} from "../recordedCliCommandRegistrations.js";
import type { CliInstance } from "./types.js";

export const CLI_DESCRIPTION =
  "Reverse engineer anything from your terminal or agent.";

export const MCP_GROUP_DESCRIPTION = "Register as MCP server";
export const COMPLETIONS_DESCRIPTION = "Generate shell completion script";

export const CLI_UPDATE_REFUSAL = {
  code: "UPDATE_FAILED",
  message:
    "Use 'rea update' to update the identified installation. The '--update' alias accepts only global output flags.",
} as const;

const HELP_SHELLS = [...CLI_COMPLETION_SHELLS].sort();

const completionsHint = (name: string): string => {
  const rows = [
    ["bash", `eval "$(${name} completions bash)"`, "# add to ~/.bashrc"],
    [
      "fish",
      `${name} completions fish | source`,
      "# add to ~/.config/fish/config.fish",
    ],
    ["nushell", `see \`${name} completions nushell\``, "# add to config.nu"],
    ["zsh", `eval "$(${name} completions zsh)"`, "# add to ~/.zshrc"],
  ] as const;
  const shellWidth = Math.max(...rows.map(([shell]) => shell.length));
  const commandWidth = Math.max(...rows.map(([, command]) => command.length));
  return `Setup:\n${rows
    .map(
      ([shell, command, comment]) =>
        `  ${shell.padEnd(shellWidth)}  ${command.padEnd(commandWidth)}  ${comment}`,
    )
    .join(
      "\n",
    )}\n\nZsh: initialize completion with \`autoload -Uz compinit; compinit\` before evaluating the zsh hook. If your shell already runs compinit, place the hook after it.`;
};

const rootHelpCommands = (cli: CliInstance): readonly HelpCommandRow[] =>
  cliCommands(cli).map(({ name, definition }) => ({
    name,
    description: definition.description,
  }));

const publicInvocation = ({ variables, platform }: UpdateEnvironment): string =>
  cliInvocation(variables, platform);

const rootPage = (cli: CliInstance, invocation: Invocation): string =>
  formatRootHelp(
    cli.name,
    invocation.rootCommands ?? rootHelpCommands(cli),
    invocation.environment,
  );

export const recordedDiscoveryPage = (
  global: CliGlobalArguments,
  controls: ParsedCliOutputArguments,
  stdoutIsTerminal: boolean,
  environment: UpdateEnvironment,
): { readonly text: string; readonly exitCode: number } | undefined => {
  const commands = recordedCliRootCommands();
  if (commands === undefined) return undefined;
  const name = PRODUCT_IDENTITY.cliBinary;
  let page: DiscoveryAnswer;
  if (global.flags.has("--llms")) {
    const scope = llmsScope(global.command, name);
    const recorded =
      scope === undefined
        ? commands.toSorted(byCommandName)
        : commands.filter((row) => row.name === scope);
    if (recorded.length === 0) return undefined;
    page = llmsPage(name, { recorded }, controls);
  } else page = answer(formatRootHelp(name, commands, environment));
  return {
    text: presentDiscoveryAnswer(page, controls, stdoutIsTerminal),
    exitCode: page.exitCode,
  };
};

const byCommandName = (
  left: { readonly name: string },
  right: { readonly name: string },
): number => left.name.localeCompare(right.name);

const formatRootHelp = (
  name: string,
  commands: readonly HelpCommandRow[],
  environment: UpdateEnvironment,
): string =>
  formatCommandListHelp(name, {
    version: PRODUCT_IDENTITY.packageVersion,
    description: CLI_DESCRIPTION,
    leading: {
      title: "Set up and maintain REA",
      commands: LIFECYCLE_COMMANDS.flatMap((lifecycle) =>
        commands.filter((command) => command.name === lifecycle),
      ),
    },
    commands: commands
      .filter((command) => !LIFECYCLE_COMMANDS.includes(command.name))
      .toSorted(byCommandName),
    hint: `New to REA? Run \`${publicInvocation(environment)} setup\` to connect it to your AI agent.`,
    globalOptions: {
      ...commandGlobalOptions,
      root: {
        integrations: [
          { name: "completions", description: COMPLETIONS_DESCRIPTION },
          {
            name: "mcp",
            description: `${MCP_GROUP_DESCRIPTION} (${[...MCP_SUBCOMMANDS.keys()].join(", ")})`,
          },
        ],
      },
    },
  });

const integrationIndex = (
  command: readonly string[],
  name: string,
  integration: string,
): number =>
  command[0] === integration
    ? 0
    : command[0] === name && command[1] === integration
      ? 1
      : -1;

type DiscoveryAnswer =
  | {
      readonly kind: "text";
      readonly text: string;
      readonly exitCode: number;
    }
  | {
      readonly kind: "rendered";
      readonly text: string;
      readonly exitCode: number;
    }
  | { readonly kind: "markup"; readonly text: string; readonly exitCode: 0 }
  | {
      readonly kind: "document";
      readonly value: unknown;
      readonly format: CliOutputFormat;
      readonly exitCode: number;
    };

const answer = (text: string, exitCode = 0): DiscoveryAnswer => ({
  kind: "text",
  text: text.endsWith("\n") ? text : `${text}\n`,
  exitCode,
});
const renderedAnswer = (text: string, exitCode = 0): DiscoveryAnswer => ({
  kind: "rendered",
  text,
  exitCode,
});
const failureAnswer = (
  ...inputs: Parameters<typeof renderFailure>
): DiscoveryAnswer => renderedAnswer(renderFailure(...inputs), 1);
const markupAnswer = (text: string): DiscoveryAnswer => ({
  kind: "markup",
  text,
  exitCode: 0,
});
const documentAnswer = (
  value: unknown,
  format: CliOutputFormat,
  exitCode = 0,
): DiscoveryAnswer => ({ kind: "document", value, format, exitCode });

const discoveryDocument = (
  value: unknown,
  format: CliOutputFormat,
  { filterSelections }: ParsedCliOutputArguments,
): DiscoveryAnswer => {
  if (!filterSelections?.ok) return documentAnswer(value, format);
  const selected = applyCliOutputFilter(
    value,
    resolveOutputFilter(value, filterSelections.value),
  );
  if (!selected.ok)
    return renderedAnswer(
      renderCliOutputArgumentError({
        format: format === "jsonl" || format === "yaml" ? format : "json",
        code: "INVALID_OUTPUT_FILTER",
        message: selected.error,
      }),
      1,
    );
  return documentAnswer(
    selected.value === undefined ? {} : selected.value,
    format,
  );
};

const presentDiscoveryAnswer = (
  result: DiscoveryAnswer,
  controls: ParsedCliOutputArguments,
  stdoutIsTerminal: boolean,
): string => {
  if (result.kind === "rendered") return result.text;
  const format = result.kind === "document" ? result.format : controls.format;
  if (result.exitCode !== 0 && format === "jsonl") {
    const error = result.kind === "document" ? result.value : result.text;
    return renderCliDocument(jsonLinesErrorRecord(error), "jsonl", false);
  }
  if (result.kind === "text") return result.text;
  const encoded =
    result.kind === "markup"
      ? result.text
      : result.format === "json" || result.format === "jsonl"
        ? renderCliDocument(result.value, result.format, stdoutIsTerminal)
        : formatCliOutput(result.value, result.format);
  const text = encoded.endsWith("\n") ? encoded : `${encoded}\n`;
  if (!controls.validation.ok) return text;
  if (controls.tokenCount) return `${estimateTokenCount(text)}\n`;
  if (!controls.tokenWindow) return text;
  const window = formatTokenWindow(text, controls);
  return window.truncated ? `${window.text}\n` : text;
};

const llmsPage = (
  name: string,
  source: LlmsSource,
  controls: ParsedCliOutputArguments,
): DiscoveryAnswer => {
  const content = llmsContent(
    source,
    { name, description: CLI_DESCRIPTION, globals: CLI_CUSTOM_GLOBAL_OPTIONS },
    controls,
  );
  return typeof content === "string"
    ? markupAnswer(content)
    : discoveryDocument(content, controls.format, controls);
};

const llmsScope = (
  command: readonly string[],
  cliName: string,
): string | undefined => {
  const name = command[0];
  if (
    name === undefined ||
    name.startsWith("-") ||
    integrationIndex(command, cliName, "mcp") >= 0 ||
    integrationIndex(command, cliName, "completions") >= 0
  )
    return undefined;
  return name;
};

const llmsAnswer = (
  cli: CliInstance,
  global: CliGlobalArguments,
  invocation: Invocation,
): DiscoveryAnswer => {
  const controls = readCliOutputArguments(global);
  if (!controls.validation.ok)
    return renderedAnswer(renderCliOutputArgumentError(controls.validation), 1);
  const name = llmsScope(global.command, cli.name);
  const full = global.flags.has("--llms-full");
  if (name !== undefined) {
    const scoped = cliCommand(cli, name);
    if (scoped === undefined)
      return unknownCommandAnswer(cli, global, invocation);
    return llmsPage(cli.name, { commands: [scoped], full }, controls);
  }
  const commands = cliCommands(cli).toSorted(byCommandName);
  return llmsPage(cli.name, { commands, full }, controls);
};

const plainDiscoveryFailure = (controls: ParsedCliOutputArguments): boolean =>
  !structuredOutputRequested(controls) && !controls.tokenWindow;

const schemaAnswer = (
  cli: CliInstance,
  global: CliGlobalArguments,
  { environment, started, stdoutIsTerminal, rootCommands }: Invocation,
): DiscoveryAnswer | undefined => {
  const name = global.command[0]!;
  const entry = cliCommands(cli).find((command) => command.name === name);
  const controls = readCliOutputArguments(global);
  const { format, formatExplicit, validation } = controls;
  if (entry === undefined) {
    const suggestion = suggestRootCommand(
      name,
      (rootCommands ?? cliCommands(cli)).map((command) => command.name),
    );
    const { command, cta, failure } = unknownCommandReply({
      name: cli.name,
      invocation: publicInvocation(environment),
      global,
      commandIndex: 0,
      suggestion: suggestion?.name,
      keepsArguments: suggestion?.keepsArguments ?? true,
    });
    if (!validation.ok || plainDiscoveryFailure(controls))
      return answer(`Error: ${failure.message}`, 1);
    return failureAnswer(
      failure,
      { command, duration: `${Math.round(performance.now() - started)}ms` },
      cta,
      cliFailurePresentation(controls, false),
      stdoutIsTerminal,
    );
  }
  if (!validation.ok)
    return renderedAnswer(renderCliOutputArgumentError(validation), 1);
  const selectedFormat = formatExplicit ? format : "toon";
  return discoveryDocument(
    commandSchemaDocument(entry, CLI_CUSTOM_GLOBAL_OPTIONS, selectedFormat),
    selectedFormat,
    controls,
  );
};

interface Invocation {
  readonly environment: UpdateEnvironment;
  readonly stdoutIsTerminal: boolean;
  readonly started: number;
  readonly rootCommands?: readonly RecordedCliRootCommand[] | undefined;
}

const updateRefusalAnswer = (
  cli: CliInstance,
  global: CliGlobalArguments,
  invocation: Invocation,
): DiscoveryAnswer => {
  const controls = readCliOutputArguments(global);
  const failure = {
    ...CLI_UPDATE_REFUSAL,
    message: redactExplicitText(
      CLI_UPDATE_REFUSAL.message,
      declaredSensitiveValues(global.command),
    ),
  };
  return failureAnswer(
    failure,
    {
      command: global.command[0] ?? cli.name,
      duration: `${Math.round(performance.now() - invocation.started)}ms`,
    },
    undefined,
    cliFailurePresentation(
      controls,
      invocation.stdoutIsTerminal && plainDiscoveryFailure(controls),
    ),
    invocation.stdoutIsTerminal,
  );
};

const retiredMcpAnswer = (
  cli: CliInstance,
  global: CliGlobalArguments,
  invocation: Invocation,
): DiscoveryAnswer => {
  const controls = readCliOutputArguments(global);
  const sensitive = declaredSensitiveValues(global.command);
  const text = (value: string): string => redactExplicitText(value, sensitive);
  return failureAnswer(
    {
      code: "MCP_MODE_REMOVED",
      message: text(
        `Per-command --mcp has been removed. Use '${cli.name} mcp' to start REA's MCP server.`,
      ),
    },
    {
      command: text(global.command[0] ?? cli.name),
      duration: `${Math.round(performance.now() - invocation.started)}ms`,
    },
    {
      description: text("Suggested command:"),
      commands: [{ command: text(`${cli.name} mcp`) }],
    },
    cliFailurePresentation(
      controls,
      invocation.stdoutIsTerminal && !structuredOutputRequested(controls),
    ),
    invocation.stdoutIsTerminal,
  );
};

const unknownCommandAnswer = (
  cli: CliInstance,
  global: CliGlobalArguments,
  { environment, stdoutIsTerminal, started, rootCommands }: Invocation,
): DiscoveryAnswer => {
  const controls = readCliOutputArguments(global);
  const selectedFormat = controls.formatExplicit ? controls.format : "toon";
  const human = stdoutIsTerminal && !structuredOutputRequested(controls);
  const unknown = global.command[0]!;
  const suggestion = suggestRootCommand(unknown, [
    ...(rootCommands ?? cliCommands(cli)).map(({ name }) => name),
    "completions",
    "mcp",
  ]);
  const update = human
    ? availableUpdate(cli.name, PRODUCT_IDENTITY.packageVersion, environment)
    : undefined;
  const notice =
    update === undefined
      ? []
      : updateNoticeCta(cli.name, update, environment).commands;
  const { command, cta, failure } = unknownCommandReply({
    name: cli.name,
    invocation: publicInvocation(environment),
    global,
    commandIndex: 0,
    suggestion: suggestion?.name,
    keepsArguments: suggestion?.keepsArguments ?? true,
    additionalCommands: notice,
  });
  return failureAnswer(
    failure,
    {
      command,
      duration: `${Math.round(performance.now() - started)}ms`,
    },
    cta,
    cliFailurePresentation(controls, human, selectedFormat),
    stdoutIsTerminal,
  );
};

const discoveryFailureAnswer = (
  command: string,
  global: CliGlobalArguments,
  { started, stdoutIsTerminal }: Invocation,
  failure: { readonly code: string; readonly message: string },
): DiscoveryAnswer => {
  const controls = readCliOutputArguments(global);
  if (!controls.validation.ok)
    return renderedAnswer(renderCliOutputArgumentError(controls.validation), 1);
  if (plainDiscoveryFailure(controls))
    return answer(`Error (${failure.code}): ${failure.message}`, 1);
  return failureAnswer(
    failure,
    {
      command,
      duration: `${Math.round(performance.now() - started)}ms`,
    },
    undefined,
    cliFailurePresentation(controls, false),
    stdoutIsTerminal,
  );
};

const completionArgumentFailure = (
  name: string,
  global: CliGlobalArguments,
  shellIndex: number,
) => {
  const shell = global.command[shellIndex];
  if (shell === undefined)
    return global.flags.has("--schema")
      ? {
          code: "PARSE_ERROR",
          message: `Shell completion scripts do not have a command schema. Use '${name} --help' to choose a shell.`,
        }
      : undefined;
  if (!HELP_SHELLS.some((value) => value === shell))
    return {
      code: "INVALID_SHELL",
      message: redactExplicitText(
        `Unknown shell '${shell}'. Supported: ${HELP_SHELLS.join(", ")}`,
        declaredSensitiveValues(global.command),
      ),
    };
  if (global.command.length > shellIndex + 1)
    return {
      code: "PARSE_ERROR",
      message: `completions expects exactly one shell. Use '${name} --help' for usage.`,
    };
  return undefined;
};

const discoveryAnswer = (
  cli: CliInstance,
  global: CliGlobalArguments,
  invocation: Invocation,
): DiscoveryAnswer | undefined => {
  const { command, flags } = global;
  const help = flags.has("--help") || flags.has("-h");
  if (flags.has("--update") && !help)
    return updateRefusalAnswer(cli, global, invocation);
  if (flags.has("--mcp"))
    return command.length === 0
      ? undefined
      : retiredMcpAnswer(cli, global, invocation);
  if (flags.has("--llms") || flags.has("--llms-full"))
    return llmsAnswer(cli, global, invocation);
  const completions = integrationIndex(command, cli.name, "completions");
  if (completions >= 0) {
    const name = `${cli.name} completions`;
    const shellIndex = completions + 1;
    if (!help) {
      const failure = completionArgumentFailure(name, global, shellIndex);
      if (failure !== undefined)
        return discoveryFailureAnswer(name, global, invocation, failure);
    }
    return help || command[shellIndex] === undefined
      ? answer(
          formatCommandHelp(name, {
            description: COMPLETIONS_DESCRIPTION,
            args: z.object({
              shell: z
                .enum(HELP_SHELLS)
                .describe("Shell to generate completions for"),
            }),
            hint: completionsHint(cli.name),
          }),
        )
      : undefined;
  }
  const mcp = integrationIndex(command, cli.name, "mcp");
  if (mcp >= 0) {
    const subcommand = command[mcp + 1];
    if (!subcommand) {
      const name = `${cli.name} mcp`;
      if (flags.has("--schema") && !help)
        return discoveryFailureAnswer(name, global, invocation, {
          code: "PARSE_ERROR",
          message: `--schema requires a subcommand. Use '${name} add --schema' for the registration schema or '${name} --help' for available commands.`,
        });
      return answer(
        formatCommandListHelp(name, {
          description: MCP_GROUP_DESCRIPTION,
          commands: [...MCP_SUBCOMMANDS].map(([name, { description }]) => ({
            name,
            description,
          })),
          globalOptions: { formats: CLI_DOCUMENT_OUTPUT_FORMATS },
        }),
      );
    }
    return help && subcommand === "doctor"
      ? answer(
          formatCommandHelp(`${cli.name} mcp doctor`, {
            description: MCP_SUBCOMMANDS.get("doctor")!.description,
          }),
        )
      : undefined;
  }
  if (flags.has("--version") && !help)
    return answer(PRODUCT_IDENTITY.packageVersion);
  if (command.length === 0) {
    if (flags.has("--schema") && !help)
      return discoveryFailureAnswer(cli.name, global, invocation, {
        code: "PARSE_ERROR",
        message: `--schema requires a command. Use '${cli.name} <command> --schema' or '${cli.name} --llms-full' for all commands.`,
      });
    return answer(rootPage(cli, invocation));
  }
  if (help) {
    const entry = cliCommands(cli).find(({ name }) => name === command[0]);
    if (entry === undefined) return answer(rootPage(cli, invocation));
    return answer(formatRegisteredCommandHelp(cli.name, entry));
  }
  if (flags.has("--schema")) return schemaAnswer(cli, global, invocation);
  if (cliCommands(cli).some(({ name }) => name === command[0]))
    return undefined;
  return unknownCommandAnswer(cli, global, invocation);
};

type ServeOptions = NonNullable<Parameters<CliInstance["serve"]>[1]>;

export const serveDiscovery = (
  cli: CliInstance,
  global: CliGlobalArguments,
  options: ServeOptions,
  environment: UpdateEnvironment,
  stdoutIsTerminal: boolean,
  rootCommands?: readonly RecordedCliRootCommand[],
): Promise<void> | undefined => {
  if (global.flags.has(UPDATE_CHECK_FLAG))
    return refreshUpdateCache(
      cli.name,
      PRODUCT_IDENTITY.packageVersion,
      environment,
    );
  const result = discoveryAnswer(cli, global, {
    environment,
    stdoutIsTerminal,
    started: performance.now(),
    rootCommands,
  });
  if (result === undefined) return undefined;
  (options.stdout ?? ((text: string) => process.stdout.write(text)))(
    presentDiscoveryAnswer(
      result,
      readCliOutputArguments(global),
      stdoutIsTerminal,
    ),
  );
  if (result.exitCode !== 0) {
    if (options.exit !== undefined) options.exit(result.exitCode);
    else process.exitCode = result.exitCode;
  }
  return Promise.resolve();
};
