import type { Writable } from "node:stream";

import {
  cliCompletionShell,
  isProjectScopedAmpRegistration,
  parseCliGlobalArguments,
  type CliGlobalArguments,
} from "./cliBuiltinArguments.js";
import {
  parseCliOutputArguments,
  readCliOutputArguments,
  renderCliOutputArgumentError,
  renderEmptyFilteredCliOutput,
  renderVersionReport,
} from "./cli/cliOutput.js";
import { cliConfigurationError } from "./cliConfiguration.js";
import { HOST_PLATFORM } from "./platform/HostPlatform.js";
import { snapshotEnvironment } from "./process/snapshotEnvironment.js";
import { CLI_COMMANDS } from "./contracts/cliCommandNames.js";
import { RECORDED_CLI_OPTION_VALUE_FLAGS } from "./recordedCliCommandRegistrations.js";
import type { VersionReportHost } from "./domain/versionReport.js";
import { PRODUCT_IDENTITY } from "./identity.js";
import type { CliInstance } from "./cli/types.js";

export interface OneShotCliHost {
  readonly environment: NodeJS.ProcessEnv;
  readonly persistentUserConfig?: true;
  readonly runtime: VersionReportHost;
  readonly stdoutIsTerminal: boolean;
  readonly resultDestination: Writable;
  readonly closedStdoutStatus: number;
  writeStdout(text: string): void;
  finishStdout?(): Promise<void>;
  writeStderr(text: string): void;
  stdoutClosed(): boolean;
  exitCode(): number;
  setExitCode(code: number): void;
  ownCliResources(close: () => Promise<void>): void;
  exit(code: number, finishOutput: () => Promise<void>): void;
  exitRequested(): boolean;
}

const recordedOptionValueFlags = (
  command: string,
): ReadonlySet<string> | undefined =>
  RECORDED_CLI_OPTION_VALUE_FLAGS !== undefined &&
  Object.hasOwn(RECORDED_CLI_OPTION_VALUE_FLAGS, command)
    ? new Set(RECORDED_CLI_OPTION_VALUE_FLAGS[command])
    : undefined;

const AMP_PROJECT_SCOPE_REFUSAL =
  "Amp does not support project-scoped registration. Run without --no-global to register Amp globally, or select a client with project settings. No client settings were changed.";

const isRootPage = (global: CliGlobalArguments): boolean => {
  const { arguments: args, command, flags, outputValues } = global;
  if (flags.has("--llms"))
    return (
      command.length === 0 &&
      [...flags].every(
        (flag) =>
          flag === "--llms" || flag === "--json" || flag === "--token-count",
      ) &&
      outputValues.every(
        ({ flag }) =>
          flag === "--format" ||
          flag === "--token-limit" ||
          flag === "--token-offset",
      )
    );
  return (
    args.length === 0 ||
    (args.length === 1 && (args[0] === "--help" || args[0] === "-h"))
  );
};

export const runOneShotCli = async (
  arguments_: readonly string[],
  host: OneShotCliHost,
): Promise<void> => {
  const global =
    cliCompletionShell(host.environment) === undefined
      ? parseCliGlobalArguments(arguments_, recordedOptionValueFlags)
      : undefined;
  const cliArguments = global?.arguments ?? arguments_;
  const outputOptions =
    global === undefined
      ? parseCliOutputArguments([])
      : readCliOutputArguments(global);
  const outputArguments = outputOptions.validation;
  const versionOutput = renderVersionReport(
    outputOptions,
    host.runtime,
    host.stdoutIsTerminal,
  );
  const configurationError = cliConfigurationError(host.environment);
  if (
    configurationError !== undefined &&
    (global?.command[0] !== "doctor" || !outputArguments.ok)
  ) {
    host.writeStderr(`${configurationError}\n`);
    host.setExitCode(1);
    return;
  }
  if (!outputArguments.ok) {
    host.writeStdout(renderCliOutputArgumentError(outputArguments));
    host.setExitCode(1);
    return;
  }
  if (versionOutput !== undefined) {
    host.writeStdout(versionOutput);
    return;
  }
  if (global !== undefined && isProjectScopedAmpRegistration(global)) {
    const refusalFormat = outputOptions.format;
    if (
      refusalFormat === "json" ||
      refusalFormat === "jsonl" ||
      refusalFormat === "yaml"
    ) {
      host.writeStdout(
        renderCliOutputArgumentError({
          format: refusalFormat,
          code: "AMP_PROJECT_SCOPE_UNSUPPORTED",
          message: AMP_PROJECT_SCOPE_REFUSAL,
        }),
      );
    } else {
      host.writeStderr(`${AMP_PROJECT_SCOPE_REFUSAL}\n`);
    }
    host.setExitCode(1);
    return;
  }

  let environment = host.environment;
  let savedDefaults: ReadonlySet<string> | undefined;
  if (
    host.persistentUserConfig === true &&
    global !== undefined &&
    global.command[0] !== CLI_COMMANDS.config &&
    global.command[0] !== CLI_COMMANDS.uninstall &&
    !global.flags.has("--help") &&
    !global.flags.has("-h") &&
    !global.flags.has("--version") &&
    !global.flags.has("-v")
  ) {
    const { loadUserConfiguration } =
      await import("./application/UserConfigurationStore.js");
    const configuration = await loadUserConfiguration(
      snapshotEnvironment(environment, HOST_PLATFORM.platform),
    );
    if (!configuration.ok) {
      const format = outputOptions.format;
      if (format === "json" || format === "jsonl" || format === "yaml")
        host.writeStdout(
          renderCliOutputArgumentError({
            format,
            code: "CONFIGURATION_INVALID",
            message: configuration.error.message,
          }),
        );
      else host.writeStderr(`${configuration.error.message}\n`);
      host.setExitCode(1);
      return;
    }
    ({ environment, savedDefaults } = configuration.value);
  }

  if (global !== undefined && isRootPage(global)) {
    const { recordedRootPage } = await import("./cli/discovery.js");
    const page = recordedRootPage(global, outputOptions, host.stdoutIsTerminal);
    if (page !== undefined) {
      host.writeStdout(page);
      return;
    }
  }

  if (
    global !== undefined &&
    global.flags.has("--update") &&
    !global.flags.has("--help") &&
    !global.flags.has("-h")
  ) {
    const { serveDiscovery } = await import("./cli/discovery.js");
    const cli: CliInstance = {
      name: PRODUCT_IDENTITY.cliBinary,
      serve: () => Promise.resolve(),
    };
    await serveDiscovery(
      cli,
      global,
      { stdout: host.writeStdout, exit: (code) => host.setExitCode(code) },
      {
        variables: snapshotEnvironment(environment, HOST_PLATFORM.platform),
        platform: HOST_PLATFORM.platform,
      },
      host.stdoutIsTerminal,
    );
    return;
  }

  const { loadCliRuntime } = await import("./cliLoader.js");
  const completion =
    global === undefined
      ? (await import("./cli/completions.js")).readCliCompletionInput(
          cliArguments,
          snapshotEnvironment(environment, HOST_PLATFORM.platform),
        )
      : undefined;
  const runtime = await loadCliRuntime(
    global ?? completion,
    environment,
    savedDefaults,
    { finalizeJavaScriptAnalysis: true },
  );
  host.ownCliResources(runtime.closeCliResources);
  const { createCliResultOutput, cliOutputCancellationStatus } =
    await import("./cli/cliResultOutput.js");
  let wroteOutput = false;
  const resultOutput = createCliResultOutput(
    outputOptions,
    host.resultDestination,
    host.finishStdout,
  );
  try {
    await runtime.createCli(resultOutput).serve([...cliArguments], {
      completion,
      stdout: (output) => {
        if (resultOutput?.handled) {
          if (resultOutput.failed && !host.stdoutClosed())
            host.writeStderr(output);
          return;
        }
        if (output.length > 0) wroteOutput = true;
        host.writeStdout(output);
      },
      exit: (code) => {
        host.exit(typeof code === "number" ? code : 0, async () =>
          resultOutput?.finish(),
        );
      },
    });
  } catch (cause) {
    const cancelledStatus = cliOutputCancellationStatus(cause);
    if (cancelledStatus !== undefined) {
      host.exit(cancelledStatus, async () => resultOutput?.finish());
      return;
    }
    if (wroteOutput) throw cause;
    const recovered = await resultOutput
      ?.recoverFormattingFailure(cause)
      .catch((writeFailure: unknown) => {
        if (!host.stdoutClosed()) throw writeFailure;
        return true;
      });
    if (!recovered) throw cause;
    host.setExitCode(host.stdoutClosed() ? host.closedStdoutStatus : 1);
  }
  if (!wroteOutput && !resultOutput?.handled)
    host.writeStdout(renderEmptyFilteredCliOutput(outputOptions) ?? "");
  if (!host.exitRequested()) await resultOutput?.finish();
};
