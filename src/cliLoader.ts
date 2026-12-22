import {
  parseCliGlobalArguments,
  type CliGlobalArguments,
} from "./cliBuiltinArguments.js";
import {
  RECORDED_CLI_COMMAND_REGISTRATIONS,
  recordedCliRootCommands,
} from "./recordedCliCommandRegistrations.js";
import {
  CLI_COMMAND_REGISTRATIONS,
  type CliCommandRegistrationId,
} from "./cli/cliCommandRegistrations.js";
import type { CliResultOutput } from "./cli/cliResultOutput.js";
import type { CliCompletionInput, CliInstance } from "./cli/types.js";

const COMMAND_OUTPUT_FLAGS: ReadonlySet<string> = new Set([
  "--json",
  "--full-output",
  "--token-count",
  "--timings",
  "--no-timings",
  "--no-retain",
]);

const COMMAND_DISCOVERY_FLAGS: ReadonlySet<string> = new Set([
  "--help",
  "-h",
  "--schema",
  "--llms",
  "--llms-full",
]);

const isRegistrationId = (id: string): id is CliCommandRegistrationId =>
  Object.hasOwn(CLI_COMMAND_REGISTRATIONS, id);

type CliRequest = CliGlobalArguments | CliCompletionInput;

const selectCliRegistrations = (
  request: CliRequest | undefined,
  recorded: Readonly<Record<string, string>> | undefined,
): readonly CliCommandRegistrationId[] | "root" | undefined => {
  if (request === undefined) return undefined;
  let name: string | undefined;
  let needsIndex = false;
  if ("kind" in request) {
    if (request.kind !== "words") return [];
    if (request.before.length === 0) return "root";
    name = parseCliGlobalArguments(request.before).command[0];
  } else {
    const { command, flags } = request;
    if (flags.has("--mcp") && command.length > 0) return [];
    if (
      flags.has("--version") &&
      !flags.has("--help") &&
      !flags.has("-h") &&
      !flags.has("--llms") &&
      !flags.has("--llms-full") &&
      !flags.has("--mcp") &&
      !flags.has("--update") &&
      !flags.has("--incur-update-check")
    )
      return [];
    for (const flag of flags)
      if (
        !COMMAND_OUTPUT_FLAGS.has(flag) &&
        !COMMAND_DISCOVERY_FLAGS.has(flag) &&
        !flag.startsWith("--timings=")
      )
        return undefined;
    name = command[0];
    needsIndex = flags.has("--llms") || flags.has("--llms-full");
  }
  if (recorded === undefined || name === undefined) return undefined;
  if (name === "mcp" || name === "completions")
    return needsIndex ? undefined : [];
  if (!Object.hasOwn(recorded, name))
    return "kind" in request || needsIndex || name.startsWith("-")
      ? undefined
      : "root";
  const id = recorded[name]!;
  return isRegistrationId(id) ? [id] : undefined;
};

export interface CliRuntime {
  createCli(resultOutput: CliResultOutput | undefined): CliInstance;
  closeCliResources(): Promise<void>;
}

export const loadCliRuntime = async (
  request: CliRequest | undefined,
  environment: NodeJS.ProcessEnv,
  savedDefaults: ReadonlySet<string> | undefined,
  options: { readonly finalizeJavaScriptAnalysis?: boolean } = {},
): Promise<CliRuntime> => {
  const selection = selectCliRegistrations(
    request,
    RECORDED_CLI_COMMAND_REGISTRATIONS,
  );
  const rootCommands =
    selection === "root" ? recordedCliRootCommands() : undefined;
  const ids: readonly CliCommandRegistrationId[] | undefined =
    selection !== "root"
      ? selection
      : rootCommands === undefined
        ? undefined
        : [];
  const javascriptAnalysis =
    options.finalizeJavaScriptAnalysis === true &&
    (ids === undefined ||
      ids.includes("coreAnalysis") ||
      ids.includes("javaScriptApplication"))
      ? new (
          await import("./cli/javascriptApplicationAnalysis.js")
        ).CliJavaScriptAnalysisHost("invocation")
      : undefined;
  const { createCliResourceCloser, closeCliResources: closeProcessResources } =
    await import("./cli/cliResources.js");
  const retainInvocationOwner = (close: () => Promise<void>) =>
    createCliResourceCloser(
      close,
      ...(javascriptAnalysis === undefined
        ? []
        : [() => javascriptAnalysis.close()]),
    );
  if (ids === undefined) {
    const { createCli, closeCliResources } = await import("./cli.js");
    return {
      createCli: (resultOutput) =>
        createCli(
          environment,
          resultOutput,
          undefined,
          savedDefaults,
          javascriptAnalysis,
        ),
      closeCliResources: retainInvocationOwner(closeCliResources),
    };
  }
  const selected = ids.map((id) => CLI_COMMAND_REGISTRATIONS[id]);
  const [modules, { createCliShell }, analysis] = await Promise.all([
    Promise.all(selected.map((registration) => registration.load())),
    import("./cli/cliShell.js"),
    selected.some((registration) => registration.analysis)
      ? import("./composition/directAnalysis.js")
      : undefined,
  ]);
  return {
    createCli: (resultOutput) =>
      createCliShell({
        selectedEnvironment: environment,
        rootCommands,
        savedDefaults,
        resultOutput,
        javascriptAnalysis,
        registrations: selected.map((registration, index) => ({
          registration,
          module: modules[index],
        })),
        ...(analysis === undefined
          ? {}
          : { createAnalysis: analysis.createDirectAnalysis }),
      }),
    closeCliResources: retainInvocationOwner(closeProcessResources),
  };
};
