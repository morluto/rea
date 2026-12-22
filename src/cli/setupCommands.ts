import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { cliDecimalField } from "./options.js";
import { withCommandCancellation } from "./commandCancellation.js";
import { z } from "zod";

import { omitEnvironmentSettings } from "../process/snapshotEnvironment.js";
import type { DoctorScope } from "../application/Doctor.js";
import {
  DESKTOP_BUILD_PROVIDER_ID,
  DOCTOR_PROVIDER_IDS,
} from "../domain/doctorProviderIds.js";
import {
  isSetupFailure,
  DEFAULT_SETUP_PYTHON_DISCOVERY_TIMEOUT_MS,
  DEFAULT_SETUP_RUNTIME_DISCOVERY_TIMEOUT_MS,
  type SetupOptions,
} from "../application/SetupTypes.js";
import { isUninstallFailure } from "../application/UninstallFailure.js";
import { homeDirectoryFromEnvironment } from "../config/homeDirectory.js";
import { localPathStringSchema } from "../domain/localPath.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import {
  MAX_NODE_TIMER_DELAY_MS,
  timerDurationMsSchema,
} from "../domain/analysisResourceLimits.js";
import {
  mcpToolFamiliesSchema,
  toolFamiliesConstraint,
} from "../config/mcpToolFamilies.js";
import { isUpdateFailure } from "../application/UpdateFailure.js";
import {
  mcpToolCatalogProfileSchema,
  type McpToolCatalogProfile,
} from "../config/mcpToolCatalogProfile.js";
import {
  confirmInteractiveSetup,
  createSetupJourney,
  promptSetupPreferences,
  renderSetupPlan,
  renderInteractiveSetupResult,
  renderSetupProgress,
} from "./interactiveSetup.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { logCliCommand } from "../cliLogging.js";
import { CLI_COMMANDS } from "../contracts/cliCommandNames.js";
import type { Logger } from "pino";
import { CLI_REPORT_WITH_TABLES_FORMATS } from "./cliOutput.js";
import { registerCliCommand } from "./commandRegistry.js";
import type { CliInstance } from "./types.js";
import { skillClientSchema, supportedClientSchema } from "./clientNameInput.js";

export const registerSetupCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
  savedDefaults: ReadonlySet<string> | undefined,
): void => {
  registerSetupCommand(cli, logger, environment, savedDefaults);
  registerDoctorCommand(cli, logger, environment, savedDefaults);
  registerMaintenanceCommands(
    cli,
    logger,
    omitEnvironmentSettings(environment, savedDefaults),
  );
};

const registerSetupCommand = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
  savedDefaults: ReadonlySet<string> | undefined,
): void => {
  registerCliCommand(cli, CLI_COMMANDS.setup, {
    description: "Configure agent integrations and optional analysis providers",
    outputPolicy: "agent-only",
    options: z.object({
      yes: z
        .boolean()
        .default(false)
        .describe("Approve user-owned setup actions without prompting"),
      installHopper: z
        .boolean()
        .default(false)
        .describe("Also approve Hopper installation with --yes"),
      desktopBuild: z
        .boolean()
        .default(false)
        .describe(
          "Prepare this host for desktop builds: pack REA's build-computer runtime and record the build settings in the selected registrations",
        ),
      installAgentenv: z
        .boolean()
        .default(false)
        .describe(
          "With --desktop-build, also install the agentenv-framework release bundles target with uv",
        ),
      client: z
        .array(supportedClientSchema)
        .default([])
        .describe("Agent integration to configure; repeat for multiple agents"),
      skillClient: z
        .array(skillClientSchema)
        .default([])
        .describe("Existing client skill destination to update; repeatable"),
      toolFamilies: z
        .string()
        .optional()
        .refine(
          (value) =>
            value === undefined ||
            mcpToolFamiliesSchema.safeParse(value).success,
          { message: toolFamiliesConstraint },
        )
        .describe(
          "Comma-separated tool families this registration advertises; omit to preserve the saved selection, or advertise every tool if none is saved. To restore every tool, remove REA_MCP_TOOL_FAMILIES from the client's registration and restart the client.",
        ),
      toolCatalogProfile: mcpToolCatalogProfileSchema
        .optional()
        .describe(
          "MCP catalog: full advertises every in-scope tool; hot-cold loads tools on demand and requires client catalog refresh. Omit to preserve the saved profile, or use full if none is saved. Restart the client after changing it.",
        ),
      allDetected: z
        .boolean()
        .default(false)
        .describe("Configure every detected supported agent"),
      skill: z
        .boolean()
        .optional()
        .describe(
          "Override the bundled skill included with agent integrations",
        ),
      dryRun: z
        .boolean()
        .default(false)
        .describe("Print the resolved plan without applying it"),
      accessible: z
        .boolean()
        .default(false)
        .describe("Use sequential accessible setup prompts"),
      runtime: z
        .enum(["node", "bun"])
        .optional()
        .describe(
          "JavaScript runtime to use for agent registrations (node or bun)",
        ),
      pythonRunner: z
        .enum(["standard", "uv", "none"])
        .optional()
        .describe(
          "Python environment to connect for analysis tools (standard, uv, or none)",
        ),
      runtimeDiscoveryTimeoutMs: cliDecimalField(
        timerDurationMsSchema
          .default(DEFAULT_SETUP_RUNTIME_DISCOVERY_TIMEOUT_MS)
          .describe(
            "Deadline for alternate JavaScript runtime discovery in milliseconds; default 5000",
          ),
      ),
      pythonDiscoveryTimeoutMs: cliDecimalField(
        timerDurationMsSchema
          .default(DEFAULT_SETUP_PYTHON_DISCOVERY_TIMEOUT_MS)
          .describe(
            "Deadline for uv Python discovery in milliseconds; default 5000",
          ),
      ),
      quick: z
        .boolean()
        .default(false)
        .describe(
          "Run quick setup with upstream defaults without prompting for profile",
        ),
      custom: z
        .boolean()
        .default(false)
        .describe(
          "Force custom setup prompts for runtime and Python environment",
        ),
    }),
    alias: { yes: "y" },
    reportFormats: ({ yes, dryRun }) =>
      yes && !dryRun ? CLI_REPORT_WITH_TABLES_FORMATS : undefined,
    run: ({ options, structuredOutput, stdoutIsTerminal }) =>
      withCommandCancellation((signal) =>
        logCliCommand(
          logger,
          CLI_COMMANDS.setup,
          () =>
            runSetupCommand(
              { options, structuredOutput, stdoutIsTerminal },
              environment,
              signal,
              savedDefaults,
            ),
          isSetupFailure,
        ),
      ),
  });
};

const registerDoctorCommand = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
  savedDefaults: ReadonlySet<string> | undefined,
): void => {
  registerCliCommand(cli, CLI_COMMANDS.doctor, {
    description: "Check whether REA is ready",
    options: z.object({
      target: localPathStringSchema
        .optional()
        .describe("Optional app path to check"),
      client: z
        .array(supportedClientSchema)
        .default([])
        .describe("Agent registration whose readiness is required; repeatable"),
      provider: z
        .array(z.enum(DOCTOR_PROVIDER_IDS))
        .default([])
        .describe(
          "Deep-analysis provider, or desktop_build for a desktop build host, whose readiness is required",
        ),
      skill: z
        .boolean()
        .optional()
        .describe("Require the installed REA skill identity to be aligned"),
    }),
    run: ({ options }) =>
      withCommandCancellation((signal) =>
        logCliCommand(
          logger,
          "doctor",
          async () => {
            const [{ runDoctorOwned }, { createSystemDoctorHost }] =
              await Promise.all([
                import("../application/Doctor.js"),
                import("../doctorRuntime.js"),
              ]);
            return runDoctorOwned(
              options.target,
              createSystemDoctorHost(
                environment,
                signal,
                HOST_PLATFORM,
                savedDefaults,
              ),
              doctorScope(options),
            );
          },
          (report) => (report.healthy ? false : "completedReport"),
        ),
      ),
  });
};

const registerMaintenanceCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
): void => {
  registerCliCommand(cli, CLI_COMMANDS.uninstall, {
    description: "Remove REA-owned agent configuration and skill files",
    options: z.object({
      project: localPathStringSchema
        .optional()
        .describe(
          "Remove owned registrations from supported project configuration files in this directory only",
        ),
      purgeData: z
        .boolean()
        .default(false)
        .describe("Also remove REA caches and state"),
    }),
    run: ({ options }) =>
      logCliCommand(
        logger,
        "uninstall",
        async () => {
          if (options.project !== undefined && options.purgeData)
            throw new ConfigurationError(
              "--project cannot be combined with --purge-data.",
            );
          const { runUninstall, systemUninstallHost } =
            await import("../application/Uninstall.js");
          return runUninstall(
            options.purgeData,
            systemUninstallHost(
              homeDirectoryFromEnvironment(environment, HOST_PLATFORM.platform),
              undefined,
              environment,
              HOST_PLATFORM.platform,
              undefined,
              options.project,
            ),
          );
        },
        isUninstallFailure,
      ),
  });
  registerCliCommand(cli, CLI_COMMANDS.update, {
    description:
      "Update this REA installation and verify the installed release",
    reportFormats: CLI_REPORT_WITH_TABLES_FORMATS,
    run: ({ structuredOutput }) =>
      logCliCommand(
        logger,
        CLI_COMMANDS.update,
        async () => {
          const [{ runUpdate }, { systemUpdateHost }] = await Promise.all([
            import("../application/Update.js"),
            import("../application/UpdateRuntime.js"),
          ]);
          return runUpdate(
            PRODUCT_IDENTITY.packageVersion,
            systemUpdateHost(
              undefined,
              undefined,
              environment,
              HOST_PLATFORM.platform,
            ),
            structuredOutput ? "structured" : "human",
          );
        },
        isUpdateFailure,
      ),
  });
};

interface SetupCommandOptions {
  readonly yes: boolean;
  readonly installHopper: boolean;
  readonly desktopBuild: boolean;
  readonly installAgentenv: boolean;
  readonly client: readonly string[];
  readonly skillClient: readonly string[];
  readonly toolFamilies?: string | undefined;
  readonly toolCatalogProfile?: McpToolCatalogProfile | undefined;
  readonly allDetected: boolean;
  readonly skill?: boolean | undefined;
  readonly dryRun: boolean;
  readonly accessible: boolean;
  readonly runtime?: "node" | "bun" | undefined;
  readonly pythonRunner?: "standard" | "uv" | "none" | undefined;
  readonly pythonDiscoveryTimeoutMs?: number | undefined;
  readonly runtimeDiscoveryTimeoutMs?: number | undefined;
  readonly quick: boolean;
  readonly custom: boolean;
}

const runSetupCommand = async (
  input: {
    readonly options: SetupCommandOptions;
    readonly structuredOutput: boolean;
    readonly stdoutIsTerminal: boolean;
  },
  environment: Readonly<NodeJS.ProcessEnv>,
  signal: AbortSignal,
  savedDefaults: ReadonlySet<string> | undefined,
) => {
  const { options } = input;
  const interactive = setupIsInteractive(
    options,
    input.structuredOutput,
    input.stdoutIsTerminal,
  );
  const journey = createSetupJourney();

  let selectedRuntime = options.runtime ?? (options.quick ? "node" : undefined);
  let selectedPythonRunner =
    options.pythonRunner ?? (options.quick ? "standard" : undefined);

  if (
    interactive &&
    !options.quick &&
    (options.custom ||
      (options.runtime === undefined && options.pythonRunner === undefined))
  ) {
    const preferences = await promptSetupPreferences(options.accessible);
    if (preferences === undefined) {
      return {
        status: "cancelled" as const,
        plannedActions: [],
        appliedActions: [],
        clients: {},
        doctor: {
          healthy: false,
          environment_healthy: false,
          availableProviders: [],
          scope: {
            mode: "explicit" as const,
            clients: [],
            providers: [],
            skill: false,
            target: null,
          },
        },
        clientStates: [],
      };
    }
    selectedRuntime = preferences.runtime;
    selectedPythonRunner = preferences.pythonRunner;
  }

  let uvPythonPath: string | undefined;
  if (selectedPythonRunner === "uv") {
    const { resolveUvPythonPath } =
      await import("../application/SetupPythonEnvironment.js");
    const discovered = resolveUvPythonPath(
      environment,
      HOST_PLATFORM.platform,
      options.pythonDiscoveryTimeoutMs ??
        DEFAULT_SETUP_PYTHON_DISCOVERY_TIMEOUT_MS,
    );
    if (!discovered.ok) {
      const failure = discovered.error;
      const reason =
        failure.kind === "timeout"
          ? "uv Python discovery timed out after " +
            String(failure.timeoutMs) +
            " ms."
          : failure.kind === "invalid_timeout"
            ? "The Python discovery deadline is invalid."
            : "The selected uv Python interpreter is unavailable.";
      const remediationAction =
        failure.kind === "timeout" &&
        failure.timeoutMs < MAX_NODE_TIMER_DELAY_MS
          ? "Retry with a larger --python-discovery-timeout-ms value, or set REA_PWNTOOLS_PYTHON to a valid interpreter."
          : "Set REA_PWNTOOLS_PYTHON to a valid interpreter, or use --python-runner standard.";
      throw new ConfigurationError(reason, {
        userMessage: reason,
        remediationAction,
      });
    }
    uvPythonPath = discovered.value;
  }

  const [{ runSetup }, { systemSetupHost }, { createSystemDoctorHost }] =
    await Promise.all([
      import("../application/Setup.js"),
      import("../application/SetupHost.js"),
      import("../doctorRuntime.js"),
    ]);
  const result = await runSetup(
    {
      ...setupRunOptions(
        input,
        interactive,
        selectedRuntime,
        selectedPythonRunner,
        uvPythonPath,
      ),
      signal,
    },
    systemSetupHost(
      createSystemDoctorHost(
        environment,
        signal,
        HOST_PLATFORM,
        savedDefaults,
        "user",
      ),
      environment,
      savedDefaults,
      {
        runtime: selectedRuntime,
        runtimeDiscoveryTimeoutMs: options.runtimeDiscoveryTimeoutMs,
      },
    ),
    interactive
      ? (actions, context) =>
          confirmInteractiveSetup(
            actions,
            options.accessible,
            context,
            signal,
            journey,
          )
      : undefined,
  );
  if (interactive) renderInteractiveSetupResult(result, environment, journey);
  else if (!input.structuredOutput && input.stdoutIsTerminal) {
    if (result.status === "planned")
      renderSetupPlan(
        result.plannedActions,
        result.remediation,
        "Dry run complete. No changes were made.",
      );
    else if (result.status === "needs_confirmation")
      renderSetupPlan(
        result.plannedActions,
        result.remediation,
        "No changes were made.",
      );
    else renderInteractiveSetupResult(result, environment, journey);
  }
  return result;
};

const setupRunOptions = (
  input: {
    readonly options: SetupCommandOptions;
    readonly structuredOutput: boolean;
  },
  interactive: boolean,
  runtime?: "node" | "bun",
  pythonRunner?: "standard" | "uv" | "none",
  uvPythonPath?: string,
): SetupOptions => {
  const { options } = input;
  const desktopBuild = options.desktopBuild || options.installAgentenv;
  const skillClients =
    options.skill === true &&
    !options.allDetected &&
    !desktopBuild &&
    options.client.length === 0 &&
    options.skillClient.length === 0 &&
    options.toolFamilies === undefined &&
    options.toolCatalogProfile === undefined
      ? ["shared"]
      : options.skillClient;
  const hasSkillClients = skillClients.length > 0;
  const hasSelectedClients = options.client.length > 0 || hasSkillClients;
  const agentIntegrationSelected =
    options.allDetected || hasSelectedClients || desktopBuild;
  const hasExplicitScope =
    agentIntegrationSelected ||
    options.skill !== undefined ||
    options.installHopper;
  const installSkill = options.skill ?? agentIntegrationSelected;
  return {
    approved: options.yes && !options.dryRun,
    installHopper: options.installHopper,
    structured: input.structuredOutput || options.dryRun,
    dryRun: options.dryRun,
    allDetectedClients: options.allDetected,
    proposeHopper: interactive || options.installHopper,
    ...(desktopBuild
      ? { desktopBuild: true, installAgentenv: options.installAgentenv }
      : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(pythonRunner !== undefined ? { pythonRunner } : {}),
    ...(uvPythonPath !== undefined ? { uvPythonPath } : {}),
    ...(hasSelectedClients ? { clientIds: options.client } : {}),
    ...(hasSkillClients ? { skillClientIds: skillClients } : {}),
    ...(hasExplicitScope ? { installSkill } : {}),
    ...(options.toolFamilies === undefined
      ? {}
      : { toolFamilies: options.toolFamilies }),
    ...(options.toolCatalogProfile === undefined
      ? {}
      : { toolCatalogProfile: options.toolCatalogProfile }),
    ...(interactive ? { onProgress: renderSetupProgress } : {}),
    ...(hasSelectedClients && !options.allDetected
      ? {
          readinessScope: {
            clients: options.client,
            ...(hasSkillClients ? { skillClients } : {}),
            providers: [
              ...(options.installHopper ? ["hopper"] : []),
              ...(desktopBuild ? [DESKTOP_BUILD_PROVIDER_ID] : []),
            ],
            skill: installSkill,
          },
        }
      : {}),
  };
};

const setupIsInteractive = (
  options: SetupCommandOptions,
  structuredOutput: boolean,
  stdoutIsTerminal: boolean,
): boolean =>
  !options.yes &&
  !options.dryRun &&
  !structuredOutput &&
  hasInteractiveTerminal(stdoutIsTerminal);

const hasInteractiveTerminal = (stdoutIsTerminal: boolean): boolean =>
  process.stdin.isTTY === true &&
  stdoutIsTerminal &&
  process.stderr.isTTY === true;

const doctorScope = (options: {
  readonly client: readonly string[];
  readonly provider: readonly string[];
  readonly skill?: boolean | undefined;
}): DoctorScope | undefined =>
  options.client.length === 0 &&
  options.provider.length === 0 &&
  options.skill === undefined
    ? undefined
    : {
        clients: options.client,
        providers: options.provider,
        skill: options.skill === true,
      };
