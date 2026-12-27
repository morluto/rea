import {
  AGENT_RESULT_BUDGET_ENVIRONMENT,
  CLI_RETAINED_EVIDENCE_ENVIRONMENT,
  cliRetainedEvidenceBytes,
} from "../domain/agentResultBudget.js";
import {
  cliRetainedEvidenceDirectory,
  NO_RETAIN_FLAG,
  type CliEvidenceRetention,
} from "./cliEvidenceRetention.js";

import {
  declaredSensitiveValues,
  type CliGlobalArguments,
} from "../cliBuiltinArguments.js";
import {
  readCliOutputArguments,
  renderCliOutputArgumentError,
  structuredOutputRequested,
  validateReportOutput,
} from "./cliOutput.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { startCommandTiming } from "./commandTiming.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  cliArgumentFailure,
  redactCliCommandFailure,
  renderCliCommandFailure,
  type CliCommandFailure,
} from "./argumentErrors.js";
import { parseCliArgv } from "./argvParser.js";
import { commandCancellationStatus } from "./commandCancellation.js";
import {
  cliCommand,
  cliCommands,
  reportFormatsFor,
} from "./commandRegistry.js";
import {
  withCliEvidencePublication,
  type CliPublicationInvocation,
} from "./cliEvidencePublication.js";
import { RECORDED_CLI_COMMAND_REGISTRATIONS } from "../recordedCliCommandRegistrations.js";
import {
  cliRefusalSpelling,
  projectCliCommandOutput,
} from "./projectCliAnalysisResult.js";
import { runWithAnalysisRefusalSpelling } from "../domain/analysisRefusalSpelling.js";
import {
  cliResultControls,
  withCliResultControls,
} from "./cliResultControls.js";
import {
  createCliResultOutput,
  type CliResultOutput,
} from "./cliResultOutput.js";
import {
  availableUpdate,
  updateNoticeCta,
  type UpdateEnvironment,
} from "./updateNotice.js";
import type { CliInstance, CliServeOptions } from "./types.js";
import { cliResultDestination } from "./cliDestination.js";

const writer = (options: CliServeOptions) =>
  options.stdout ??
  ((text: string) => {
    process.stdout.write(text);
  });
const exit = (options: CliServeOptions, code: number) => {
  if (options.exit !== undefined) options.exit(code);
  else process.exitCode = code;
};

const invocationRetention = (
  global: CliGlobalArguments,
  environment: UpdateEnvironment,
): CliEvidenceRetention | undefined => {
  if (global.flags.has(NO_RETAIN_FLAG)) return undefined;
  const capBytes = cliRetainedEvidenceBytes(
    environment.variables[CLI_RETAINED_EVIDENCE_ENVIRONMENT],
  );
  if (capBytes === 0) return undefined;
  try {
    return {
      directory: cliRetainedEvidenceDirectory(
        environment.variables,
        environment.platform,
      ),
      capBytes,
    };
  } catch {
    return undefined;
  }
};

const publicationInvocation = (
  global: CliGlobalArguments,
  environment: UpdateEnvironment,
  controls: ReturnType<typeof readCliOutputArguments>,
): CliPublicationInvocation => ({
  agentBudgetSeed: environment.variables[AGENT_RESULT_BUDGET_ENVIRONMENT],
  hasFilterOutput: controls.filterOutput !== undefined,
  retention: invocationRetention(global, environment),
});

export const runCliCommand = async (
  cli: CliInstance,
  global: CliGlobalArguments,
  options: CliServeOptions,
  environment: UpdateEnvironment,
  providedOutput: CliResultOutput | undefined,
): Promise<void> => {
  const controls = readCliOutputArguments(global);
  if (!controls.validation.ok) {
    writer(options)(renderCliOutputArgumentError(controls.validation));
    exit(options, 1);
    return;
  }
  const entry = cliCommand(cli, global.command[0] ?? "");
  if (entry === undefined) {
    writer(options)(
      "Start REA's MCP server with 'rea mcp' through the public executable.\n",
    );
    exit(options, 1);
    return;
  }
  const output =
    providedOutput ??
    createCliResultOutput(controls, cliResultDestination(options.stdout));
  if (output === undefined)
    throw new Error("Admitted CLI output has no output owner");
  output.begin(controls);
  const timing = startCommandTiming(global.timings);
  const stdoutIsTerminal = output.isTerminal;
  const structuredOutput = structuredOutputRequested(controls);
  const human = stdoutIsTerminal && !structuredOutput;
  const update =
    stdoutIsTerminal &&
    !structuredOutputRequested({ ...controls, fullOutput: false })
      ? availableUpdate(cli.name, PRODUCT_IDENTITY.packageVersion, environment)
      : undefined;
  const cta =
    update === undefined
      ? undefined
      : updateNoticeCta(cli.name, update, environment);
  const sensitive =
    entry.definition.options?.shape.sensitiveValue === undefined
      ? []
      : declaredSensitiveValues(global.command);
  let commandSignalStatus: ReturnType<typeof commandCancellationStatus>;
  const report = (failure: CliCommandFailure, status = 1) => {
    writer(options)(
      renderCliCommandFailure(redactCliCommandFailure(failure, sensitive), {
        cli: cli.name,
        entry,
        duration: timing.duration(),
        stdoutIsTerminal,
        controls,
        cta,
      }),
    );
    exit(options, status);
  };
  try {
    const parsed = parseCliArgv(
      global.command.slice(1),
      entry.definition,
      global.commandIndices.at(-1) === global.arguments.length - 1
        ? "command"
        : "global",
    );
    if (!parsed.ok) {
      report(cliArgumentFailure(cli.name, entry.name, parsed.error));
      return;
    }
    const recordStream = entry.definition.outputPolicy === "jsonl-stream";
    const validation = validateReportOutput(
      controls,
      reportFormatsFor(entry.definition, parsed.value.options),
      recordStream,
    );
    if (!validation.ok) {
      writer(options)(renderCliOutputArgumentError(validation));
      exit(options, 1);
      return;
    }
    await withCliEvidencePublication(
      () =>
        withCliResultControls(async () => {
          const projection = {
            operations: entry.operations,
            commands: cliCommands(cli),
            cliName: cli.name,
            recordedCommands: RECORDED_CLI_COMMAND_REGISTRATIONS,
          };
          let terminalText: string | undefined;
          const rawValue = await runWithAnalysisRefusalSpelling(
            cliRefusalSpelling(projection, entry.name),
            () =>
              entry.definition.run({
                ...parsed.value,
                ...(recordStream ? { records: output.beginRecords() } : {}),
                ...(human && !controls.tokenWindow
                  ? {
                      presentInTerminal: (text: string) => {
                        terminalText = text;
                      },
                    }
                  : {}),
                structuredOutput,
                stdoutIsTerminal,
                preview: async (value) => {
                  const shown = await output.write(value, {
                    command: entry.name,
                    duration: timing.duration(),
                  });
                  return (
                    shown &&
                    !output.failed &&
                    output.error === undefined &&
                    controls.filterOutput === undefined &&
                    !controls.tokenCount &&
                    !controls.tokenWindow
                  );
                },
              }),
          );
          commandSignalStatus = commandCancellationStatus(rawValue);
          if (rawValue.failure !== undefined) process.exitCode ||= 1;
          const delivered = rawValue.projectFailure((value) =>
            projectCliCommandOutput(value, projection),
          );
          if (!output.handled)
            await output.write(delivered, {
              command: entry.name,
              duration: timing.duration(),
              renderOutput:
                !human ||
                (terminalText === undefined &&
                  entry.definition.outputPolicy !== "agent-only"),
              terminalText,
              collectCliControls: cliResultControls,
              cta,
            });
        }),
      publicationInvocation(global, environment, controls),
    );
    if (
      output.error !== undefined ||
      (output.failed && commandSignalStatus !== undefined)
    )
      exit(options, commandSignalStatus ?? 1);
  } catch (cause: unknown) {
    if (output.handled) throw cause;
    report(
      {
        code: "UNKNOWN",
        message: errorMessage(cause),
      },
      commandCancellationStatus(cause),
    );
  } finally {
    if (providedOutput === undefined) await output.finish();
    timing.finish();
  }
};
