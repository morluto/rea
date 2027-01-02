import { CliOutcome } from "../cliLogging.js";
import type { CliInstance } from "./types.js";
import type { Logger } from "pino";

import { browserCliError } from "./browserCliError.js";
import {
  browserTargetProjection,
  createCliBrowserProvider,
  observeThroughBrowser,
} from "./browserContractCommands.js";
import { contractNamed } from "./contractCliDescription.js";
import {
  admittedContractInput,
  registerContractCommand,
  type ContractCommandContext,
} from "./contractCommand.js";
import {
  commandRoute,
  contractInputBranch,
  registerRoutedCommand,
} from "./routedContractCommand.js";
import {
  captureOwnedWebScreenshot,
  captureWebScreenshot,
  compareParsedWebCaptureEvidence,
  compareWebScreenshotEvidence,
  discoverWebMcpTools,
} from "../application/BrowserObservationService.js";
import { BROWSER_TOOL_CONTRACTS } from "../contracts/browserToolContracts.js";
import {
  isScenarioCaptureDocument,
  type BrowserCaptureComparisonRequest,
} from "../domain/browserCaptureComparison.js";
import { isOwnedWebScreenshotInput } from "../domain/webScreenshot.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import { cliOutcomeFromResult } from "../cliLogging.js";

export const registerAdvancedBrowserCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<Record<string, string | undefined>>,
): void => {
  const discoverWebMcp = contractNamed(
    BROWSER_TOOL_CONTRACTS,
    "discover_webmcp_tools",
  );
  registerContractCommand(
    cli,
    logger,
    discoverWebMcp,
    {
      description: "Passively discover page-declared WebMCP tools",
      ...browserTargetProjection,
      fields: {
        ...browserTargetProjection.fields,
        observation_ms: {
          description: "Observation duration in milliseconds",
        },
      },
    },
    observeThroughBrowser(discoverWebMcp, discoverWebMcpTools, environment),
  );
  registerCaptureDiff(cli, logger);
  registerScreenshot(cli, logger, environment);
  registerScreenshotDiff(cli, logger);
};

const registerScreenshot = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<Record<string, string | undefined>>,
): void => {
  const contract = contractNamed(
    BROWSER_TOOL_CONTRACTS,
    "capture_web_screenshot",
  );
  registerContractCommand(
    cli,
    logger,
    contract,
    {
      description:
        "Capture one visible page viewport from a selected CDP target or a disposable REA-owned headless browser",
      positionals: ["cdp_endpoint", "target_id"],
      flatten: {
        viewport: {
          width: { name: "viewportWidth" },
          height: { name: "viewportHeight" },
        },
      },
      fields: {
        cdp_endpoint: {
          name: "endpoint",
          description: "Passive mode: loopback CDP endpoint",
        },
        target_id: { description: "Target ID from list-browser-targets" },
        allowed_origins: { description: "Optional exact-origin filter" },
        url: {
          description:
            "Owned mode: absolute HTTP(S) page URL loaded in a disposable headless browser; omit endpoint and targetId",
        },
        command_timeout_ms: {
          description: "Command deadline in milliseconds",
        },
      },
    },
    async (_input, context) => {
      const admitted = admittedContractInput(context);
      if (!admitted.ok) return browserCliError(admitted.error);
      const input = admitted.value;
      const { signal } = context;
      if (isOwnedWebScreenshotInput(input)) {
        const { createBrowserScenarioProvider } =
          await import("../composition/browserScenario.js");
        const provider = createBrowserScenarioProvider(environment);
        return finishAnalysisCommand(
          () => captureOwnedWebScreenshot(provider, input, { signal }),
          {
            close: async () => {
              await provider.close?.();
            },
          },
          provider.identity().id,
          contract.name,
          signal,
        ).then(cliOutcomeFromResult);
      }
      const provider = await createCliBrowserProvider(environment);
      return finishAnalysisCommand(
        () => captureWebScreenshot(provider, input, { signal }),
        {
          close: async () => {
            await provider.close?.();
          },
        },
        provider.identity().id,
        contract.name,
        signal,
      ).then(cliOutcomeFromResult);
    },
  );
};

const registerCaptureDiff = (cli: CliInstance, logger: Logger): void => {
  const contract = contractNamed(
    BROWSER_TOOL_CONTRACTS,
    "compare_web_captures",
  );
  const command = {
    description:
      "Compare two normalized passive captures or recorded browser scenarios",
  };
  const beforeJson = "beforeJson must be inline JSON or a JSON file path";
  const afterJson = "afterJson must be inline JSON or a JSON file path";
  const before = {
    name: "beforeJson",
    description: "Earlier normalized web capture JSON or JSON file path",
  };
  const after = {
    name: "afterJson",
    description: "Later normalized web capture JSON or JSON file path",
  };
  const scenarios = contractInputBranch(contract, "before_scenario");
  const passive = contractInputBranch(contract, "before");
  registerRoutedCommand(cli as unknown as CliInstance, logger, command, [
    commandRoute(
      scenarios,
      {
        ...command,
        positionals: ["before_scenario", "after_scenario"],
        jsonInputs: {
          before_scenario: beforeJson,
          after_scenario: afterJson,
          normalization:
            "normalizationJson must be inline JSON or a JSON file path",
        },
        fields: {
          before_scenario: before,
          after_scenario: after,
          normalization: {
            name: "normalizationJson",
            description:
              "Recorded literal normalization policy JSON or JSON file path for browser scenarios",
          },
        },
      },
      compareCaptures,
      {
        takes: async (values) =>
          isScenarioCaptureDocument(values.beforeJson) ||
          isScenarioCaptureDocument(values.afterJson),
        requirement: "recorded browser scenario captures",
      },
    ),
    commandRoute(
      passive,
      {
        ...command,
        positionals: ["before", "after"],
        jsonInputs: { before: beforeJson, after: afterJson },
        fields: { before, after },
      },
      compareCaptures,
      { requirement: "passive page captures" },
    ),
  ]);
};

const compareCaptures = async (
  _input: unknown,
  {
    operation,
    parsed,
  }: ContractCommandContext<
    Readonly<Record<string, unknown>>,
    BrowserCaptureComparisonRequest
  >,
): Promise<CliOutcome> => {
  if (parsed === undefined)
    throw new Error(`${operation} admits its decoded captures`);
  const result = await compareParsedWebCaptureEvidence(parsed);
  return result.ok
    ? new CliOutcome(result.value)
    : browserCliError(result.error);
};

const registerScreenshotDiff = (cli: CliInstance, logger: Logger): void => {
  const contract = contractNamed(
    BROWSER_TOOL_CONTRACTS,
    "compare_web_screenshots",
  );
  registerContractCommand(
    cli,
    logger,
    contract,
    {
      description: "Compare two self-verifying PNG artifact JSON values",
      positionals: ["before", "after"],
      jsonInputs: {
        before: "beforeJson must be inline JSON or a JSON file path",
        after: "afterJson must be inline JSON or a JSON file path",
        regions: "regions must be an inline JSON array or a JSON file path",
      },
      fields: {
        before: {
          name: "beforeJson",
          description: "Earlier screenshot artifact JSON or JSON file path",
        },
        after: {
          name: "afterJson",
          description: "Later screenshot artifact JSON or JSON file path",
        },
        channel_threshold: {
          description: "Per-channel difference threshold for changed pixels",
        },
        region_cell_pixels: {
          description:
            "Cell size that groups nearby changed pixels into one region",
        },
        max_regions: {
          description: "Most changed regions to return, largest first",
        },
        include_diff_image: {
          description: "Also return a PNG with changed pixels in red",
        },
        max_region_pixel_visits: {
          description:
            "Maximum additional pixel visits across selected regions",
        },
        max_working_memory_bytes: {
          description: "Maximum estimated memory for the decoded images",
        },
        regions: {
          description:
            "Rectangles in PNG pixels as a JSON array or JSON file path",
        },
      },
    },
    async (_input, context) => {
      const admitted = admittedContractInput(context);
      if (!admitted.ok) return browserCliError(admitted.error);
      const result = await compareWebScreenshotEvidence(admitted.value);
      return result.ok
        ? new CliOutcome(result.value)
        : browserCliError(result.error);
    },
  );
};
