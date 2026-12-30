import {
  CliOutcome,
  cliAnalysisFailure,
  cliFailureOutcome,
} from "../cliLogging.js";
import type { Logger } from "pino";

import { captureBrowserScenario } from "../application/BrowserScenarioCaptureService.js";
import type { BrowserScenarioCapturePort } from "../ports/BrowserScenarioCapturePort.js";
import { publishCliAnalysisEvidence } from "./analysisEvidenceDelivery.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractDocumentCommand } from "./contractDocumentCommand.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import type { CliInstance } from "./types.js";
import { CLI_COMMANDS } from "../contracts/cliCommandNames.js";
import { BROWSER_SCENARIO_TOOL_CONTRACTS } from "../contracts/browserScenarioToolContracts.js";
import type { AnalysisInputError } from "../domain/analysisErrorCore.js";
import {
  browserScenarioSchema,
  type BrowserScenario,
} from "../domain/browserScenario.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { err, ok, type Result } from "../domain/result.js";

const contract = contractNamed(
  BROWSER_SCENARIO_TOOL_CONTRACTS,
  "capture_browser_scenario",
);
const CAPTURE_ERROR = "Browser scenario capture failed";
const PROVIDER_ID = "rea-playwright-browser-scenario";
const document =
  "Inline browser scenario JSON, JSON file path, or '-' for stdin";
const callerPaths = [["browser", "executable_path"]] as const;

export const registerBrowserScenarioCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<Record<string, string | undefined>>,
  options: {
    readonly createProvider?: (
      environment: Readonly<Record<string, string | undefined>>,
    ) => BrowserScenarioCapturePort;
  } = {},
): void => {
  registerContractDocumentCommand(
    cli,
    logger,
    contract,
    {
      result: "contract",
      description:
        "Run one bounded Playwright browser scenario and return Evidence",
      document,
      callerPaths,
      evidenceDelivery: true,
    },
    async (input, { signal, operation, delivery, spelled }) => {
      if (delivery === undefined)
        throw new Error(`${operation} declares evidenceDelivery`);
      const scenario = parseBrowserScenario(input, spelled);
      if (!scenario.ok) return cliFailureOutcome(scenario.error, CAPTURE_ERROR);
      const provider =
        options.createProvider === undefined
          ? await import("../composition/browserScenario.js").then(
              ({ createBrowserScenarioProvider }) =>
                createBrowserScenarioProvider(environment),
            )
          : options.createProvider(environment);
      const result = await finishAnalysisCommand(
        () => captureBrowserScenario(provider, scenario.value, { signal }),
        {
          close: async () => {
            await provider?.close?.();
          },
        },
        PROVIDER_ID,
        operation,
        signal,
        undefined,
        { failureProjection: "initial" },
      );
      if (!result.ok) return cliAnalysisFailure(result.error, CAPTURE_ERROR);
      return publishCliAnalysisEvidence(result, {
        operation,
        signal,
        detail: delivery.detail,
        evidenceOutput: delivery.evidenceOutput,
        rerunRecoversResult: delivery.rerunRecoversResult,
      });
    },
  );
  registerContractDocumentCommand(
    cli,
    logger,
    contract,
    {
      result: "local",
      command: CLI_COMMANDS.validateBrowserScenario,
      description:
        "Validate one browser scenario without launching or attaching to a browser",
      document,
      callerPaths,
      omit: {
        detail:
          "validation runs no browser and delivers no Evidence; pass --detail to capture-browser-scenario",
      },
    },
    async (input, { spelled }) => {
      const scenario = parseBrowserScenario(input, spelled);
      if (!scenario.ok)
        return cliFailureOutcome(
          scenario.error,
          "Browser scenario validation failed",
        );
      return new CliOutcome({
        valid: true,
        actions: scenario.value.actions.length,
        secrets: scenario.value.secrets.length,
      });
    },
  );
};

const parseBrowserScenario = (
  input: unknown,
  spelled: unknown,
): Result<BrowserScenario, AnalysisInputError> => {
  const scenario = browserScenarioSchema.safeParse(input);
  return scenario.success
    ? ok(scenario.data)
    : err(
        analysisInputErrorFromIssues(
          contract.name,
          scenario.error.issues,
          spelled,
          { cause: scenario.error },
        ),
      );
};
