import type { CliInstance } from "./types.js";
import { z } from "zod";

import {
  captureProcessScenarioFile,
  projectCaptureFileFailure,
} from "../application/process/ProcessCli.js";
import {
  compareParsedProcessEvidence,
  readProcessComparisonSource,
} from "../application/process/ProcessComparisonService.js";
import { SESSION_TOOL_CONTRACTS } from "../contracts/sessionToolContracts.js";
import { ok } from "../domain/result.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { registerCliCommand } from "./commandRegistry.js";
import { cliOutcomeFromResult, logCliResult } from "../cliLogging.js";
import type { Logger } from "pino";
import { CLI_COMMANDS } from "../contracts/cliCommandNames.js";
import { localPathStringSchema } from "../domain/localPath.js";
import { withCommandCancellation } from "./commandCancellation.js";

export const registerProcessCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<Record<string, string | undefined>>,
): void => {
  registerCliCommand(
    cli,
    CLI_COMMANDS.captureProcess,
    {
      description: "Capture one caller-selected process scenario",
      args: z.object({
        scenario: localPathStringSchema.describe("Scenario JSON path"),
      }),
      run: ({ args }) =>
        withCommandCancellation((signal) =>
          logCliResult(
            logger,
            CLI_COMMANDS.captureProcess,
            "Process command failed",
            () =>
              captureProcessScenarioFile(args.scenario, environment, signal),
          ),
        ),
    },
    {
      operations: [{ name: "capture_process_scenario", flags: {} }],
      source: {
        kind: "host",
        outputContracts: [
          contractNamed(SESSION_TOOL_CONTRACTS, "capture_process_scenario"),
        ],
      },
    },
  );
  registerContractCommand(
    cli as CliInstance,
    logger,
    contractNamed(SESSION_TOOL_CONTRACTS, "compare_process_captures"),
    {
      description: "Compare two process capture Evidence JSON files",
      positionals: ["left", "right", "trace_spec"],
      jsonInputs: {
        left: "left must be capture Evidence JSON or a JSON file path",
        right: "right must be capture Evidence JSON or a JSON file path",
        trace_spec: "traceSpec must be JSON or a JSON file path",
      },
      jsonInputChecks: {
        left: (value) =>
          readProcessComparisonSource("left", value, projectCaptureFileFailure),
        right: (value) =>
          readProcessComparisonSource(
            "right",
            value,
            projectCaptureFileFailure,
          ),
      },
      fields: {
        left: { description: "Left capture Evidence JSON path" },
        right: { description: "Right capture Evidence JSON path" },
        trace_spec: {
          name: "traceSpec",
          description:
            "Optional partial-order or finite-trace specification path",
        },
        max_capture_age_ms: {
          description:
            "Refuse a capture completed more than this many milliseconds ago; omitted applies no age limit",
        },
      },
    },
    async (_input, { checked, parsed }) => {
      const result = compareParsedProcessEvidence(
        checked.left!,
        checked.right!,
        {
          ...(parsed?.max_capture_age_ms === undefined
            ? {}
            : { maxCaptureAgeMs: parsed.max_capture_age_ms }),
          ...(parsed?.trace_spec === undefined
            ? {}
            : { traceSpecification: parsed.trace_spec }),
        },
      );
      return cliOutcomeFromResult(
        result.ok ? ok(result.value.evidence) : result,
      );
    },
  );
};
