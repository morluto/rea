import type { CliGlobalArguments } from "./cliBuiltinArguments.js";
import { RECORDED_CLI_COMMAND_REGISTRATIONS } from "./recordedCliCommandRegistrations.js";
import {
  CLI_COMMAND_REGISTRATIONS,
  type CliCommandRegistrationId,
} from "./cli/cliCommandRegistrations.js";
import type { CliResultOutput } from "./cli/cliResultOutput.js";
import type { CliInstance } from "./cli/types.js";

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

const selectCliRegistrations = (
  global: CliGlobalArguments | undefined,
  recorded: Readonly<Record<string, string>> | undefined,
): readonly CliCommandRegistrationId[] | undefined => {
  if (global === undefined) return undefined;
  const { command, flags } = global;
  if (flags.has("--mcp") && command.length > 0) return [];
  if (command.length === 0 && flags.size === 1 && flags.has("--version"))
    return [];
  if (recorded === undefined) return undefined;
  for (const flag of flags)
    if (
      !COMMAND_OUTPUT_FLAGS.has(flag) &&
      !COMMAND_DISCOVERY_FLAGS.has(flag) &&
      !flag.startsWith("--timings=")
    )
      return undefined;
  const name = command[0];
  if (
    (name === "mcp" || name === "completions") &&
    !flags.has("--llms") &&
    !flags.has("--llms-full")
  )
    return [];
  if (name === undefined || !Object.hasOwn(recorded, name)) return undefined;
  const id = recorded[name]!;
  return isRegistrationId(id) ? [id] : undefined;
};

export interface CliRuntime {
  createCli(resultOutput: CliResultOutput | undefined): CliInstance;
  closeCliResources(): Promise<void>;
}

export const loadCliRuntime = async (
  global: CliGlobalArguments | undefined,
  environment: NodeJS.ProcessEnv,
  savedDefaults: ReadonlySet<string> | undefined,
  options: { readonly finalizeJavaScriptAnalysis?: boolean } = {},
): Promise<CliRuntime> => {
  const ids = selectCliRegistrations(
    global,
    RECORDED_CLI_COMMAND_REGISTRATIONS,
  );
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
