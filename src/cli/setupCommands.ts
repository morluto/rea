import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { confirm } from "@clack/prompts";
import { writeFile } from "node:fs/promises";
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
  type SetupOptions,
} from "../application/SetupTypes.js";
import { isUninstallFailure } from "../application/UninstallFailure.js";
import { homeDirectoryFromEnvironment } from "../config/homeDirectory.js";
import { localPathStringSchema } from "../domain/localPath.js";
import {
  MCP_TOOL_PACKS,
  type McpToolPackId,
} from "../contracts/mcpToolPacks.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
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
  chooseInteractiveToolPack,
  confirmInteractiveSetup,
  createSetupJourney,
  renderSetupPlan,
  renderInteractiveSetupResult,
  renderSetupProgress,
} from "./interactiveSetup.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { logCliCommand } from "../cliLogging.js";
import { writeOutputText } from "./jsonOutput.js";
import { CLI_COMMANDS } from "../contracts/cliCommandNames.js";
import type { Logger } from "pino";
import {
  CLI_REPORT_WITH_TABLES_FORMATS,
  CLI_SINGLE_REPORT_FORMATS,
} from "./cliOutput.js";
import { registerCliCommand } from "./commandRegistry.js";
import { cliInvocation } from "../application/ClientRegistrationIdentity.js";
import { doctorSummary } from "./doctorSummary.js";
import { confirmUninstall, uninstallSummary } from "./interactiveUninstall.js";
import { updateSummary } from "./updateSummary.js";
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
  registerSupportReportCommand(cli, logger, environment, savedDefaults);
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
      toolPack: z
        .enum(["choose", ...MCP_TOOL_PACKS.map(({ id }) => id)] as const)
        .optional()
        .describe(
          "Choose a smaller set of tools by task. Use choose for a guided choice, or all to restore all current families. Restart the client after setup.",
        ),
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
          "Comma-separated tool families. Add views to page through saved results. Omit both options to keep the saved selection or start with every tool.",
        ),
      dshToolLoading: z
        .enum(["eager", "on-demand"])
        .optional()
        .describe(
          "With --client dsh, load definitions up front (eager) or reuse them as needed (on-demand). On-demand selects the full server catalog. Restart DSH after changing this setting.",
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
    run: ({ options, presentInTerminal }) =>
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
            const report = await runDoctorOwned(
              options.target,
              createSystemDoctorHost(
                environment,
                signal,
                HOST_PLATFORM,
                savedDefaults,
              ),
              doctorScope(options),
            );
            presentInTerminal?.(
              doctorSummary(report, {
                invocation: cliInvocation(environment, HOST_PLATFORM.platform),
                tools: {
                  platform: HOST_PLATFORM.platform,
                  offerHopper: HOST_PLATFORM.platform === "darwin",
                },
              }),
            );
            return report;
          },
          (report) => (report.healthy ? false : "completedReport"),
        ),
      ),
  });
};

const registerSupportReportCommand = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<NodeJS.ProcessEnv>,
  savedDefaults: ReadonlySet<string> | undefined,
): void => {
  registerCliCommand(cli, CLI_COMMANDS.supportReport, {
    description:
      "Preview a redacted support report with only the checks you select",
    options: z.object({
      client: z
        .array(supportedClientSchema)
        .default([])
        .describe("Check this agent registration (repeatable)"),
      provider: z
        .array(z.enum(DOCTOR_PROVIDER_IDS))
        .default([])
        .describe("Check this provider's readiness (repeatable)"),
      skill: z
        .boolean()
        .default(false)
        .describe("Check the installed REA skill"),
      out: localPathStringSchema
        .optional()
        .describe("Save the preview to a new JSON file after approval"),
      yes: z
        .boolean()
        .default(false)
        .describe("Approve saving the report without prompting"),
    }),
    alias: { yes: "y" },
    reportFormats: CLI_SINGLE_REPORT_FORMATS,
    run: ({ options, stdoutIsTerminal, unfilteredOutput }) =>
      withCommandCancellation((signal) =>
        logCliCommand(logger, CLI_COMMANDS.supportReport, async () => {
          const [{ collectSupportReportOwned }, { createSystemDoctorHost }] =
            await Promise.all([
              import("../application/SupportReport.js"),
              import("../doctorRuntime.js"),
            ]);
          const host = createSystemDoctorHost(
            environment,
            signal,
            HOST_PLATFORM,
            savedDefaults,
          );
          const report = await collectSupportReportOwned(
            host,
            {
              clients: options.client,
              providers: options.provider,
              skill: options.skill,
            },
            environment,
          );
          const { out, yes } = options;
          if (out === undefined) return report;
          const refuse = (message: string): never => {
            throw new ConfigurationError(message, { userMessage: message });
          };
          if (!unfilteredOutput)
            return refuse(
              "Report not saved. Show the full preview without filters or token controls to save it.",
            );
          const document = JSON.stringify(report, null, 2) + "\n";
          await writeOutputText(process.stderr, document, signal);
          if (!yes) {
            if (!hasInteractiveTerminal(stdoutIsTerminal))
              return refuse(
                "Preview only. Run the same command with --yes to save the report.",
              );
            const approved = await confirm({
              input: process.stdin,
              output: process.stderr,
              message: "Save this report to the new JSON file?",
              initialValue: false,
              signal,
            });
            signal.throwIfAborted();
            if (approved !== true)
              return refuse("Report not saved. You declined the write.");
          }
          signal.throwIfAborted();
          try {
            await writeFile(out, document, {
              flag: "wx",
              mode: 0o600,
            });
          } catch {
            return refuse(
              "Could not save the report. Choose a new filename in a folder you can write to.",
            );
          }
          return report;
        }),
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
      yes: z
        .boolean()
        .default(false)
        .describe("Remove without asking first in a terminal"),
    }),
    alias: { yes: "y" },
    run: ({ options, stdoutIsTerminal, presentInTerminal }) =>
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
          const result = await runUninstall(
            options.purgeData,
            systemUninstallHost(
              homeDirectoryFromEnvironment(environment, HOST_PLATFORM.platform),
              undefined,
              environment,
              HOST_PLATFORM.platform,
              undefined,
              options.project,
            ),
            !options.yes &&
              presentInTerminal !== undefined &&
              hasInteractiveTerminal(stdoutIsTerminal)
              ? confirmUninstall
              : undefined,
          );
          presentInTerminal?.(
            uninstallSummary(result, {
              globalCommand:
                cliInvocation(environment, HOST_PLATFORM.platform) ===
                PRODUCT_IDENTITY.cliBinary,
              project: options.project,
            }),
          );
          return result;
        },
        isUninstallFailure,
      ),
  });
  registerCliCommand(cli, CLI_COMMANDS.update, {
    description:
      "Update this REA installation and verify the installed release",
    reportFormats: CLI_REPORT_WITH_TABLES_FORMATS,
    run: ({ structuredOutput, presentInTerminal }) =>
      logCliCommand(
        logger,
        CLI_COMMANDS.update,
        async () => {
          const [{ runUpdate }, { systemUpdateHost }] = await Promise.all([
            import("../application/Update.js"),
            import("../application/UpdateRuntime.js"),
          ]);
          const result = await runUpdate(
            PRODUCT_IDENTITY.packageVersion,
            systemUpdateHost(
              undefined,
              undefined,
              environment,
              HOST_PLATFORM.platform,
            ),
            structuredOutput ? "structured" : "human",
          );
          presentInTerminal?.(
            updateSummary(result, {
              invocation: cliInvocation(environment, HOST_PLATFORM.platform),
              platform: HOST_PLATFORM.platform,
            }),
          );
          return result;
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
  readonly toolPack?: McpToolPackId | "choose" | undefined;
  readonly dshToolLoading?: SetupOptions["dshToolLoading"];
  readonly toolCatalogProfile?: McpToolCatalogProfile | undefined;
  readonly allDetected: boolean;
  readonly skill?: boolean | undefined;
  readonly dryRun: boolean;
  readonly accessible: boolean;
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
  if (options.dshToolLoading !== undefined && !options.client.includes("dsh"))
    throw new ConfigurationError("--dsh-tool-loading requires --client dsh.");
  if (
    options.dshToolLoading === "on-demand" &&
    options.toolCatalogProfile === "hot-cold"
  )
    throw new ConfigurationError(
      "Use --tool-catalog-profile full with --dsh-tool-loading on-demand.",
    );
  if (options.toolPack !== undefined && options.toolFamilies !== undefined)
    throw new ConfigurationError(
      "Choose either --tool-pack or --tool-families.",
    );
  if (options.toolPack === "choose" && !interactive)
    throw new ConfigurationError(
      "The tool picker needs an interactive terminal. Specify a pack directly, for example --tool-pack web.",
    );
  const journey = createSetupJourney();
  const [{ runSetup }, { systemSetupHost }, { createSystemDoctorHost }] =
    await Promise.all([
      import("../application/Setup.js"),
      import("../application/SetupHost.js"),
      import("../doctorRuntime.js"),
    ]);
  const result = await runSetup(
    { ...setupRunOptions(input, interactive), signal },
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
      renderSetupPlan(result, "Dry run complete. No changes were made.");
    else if (result.status === "needs_confirmation")
      renderSetupPlan(result, "No changes were made.");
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
    options.toolPack === undefined &&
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
    ...(hasSelectedClients ? { clientIds: options.client } : {}),
    ...(hasSkillClients ? { skillClientIds: skillClients } : {}),
    ...(hasExplicitScope ? { installSkill } : {}),
    ...(options.toolPack === undefined ? {} : { toolPack: options.toolPack }),
    ...(options.toolFamilies === undefined
      ? {}
      : { toolFamilies: options.toolFamilies }),
    ...(options.dshToolLoading === undefined
      ? {}
      : { dshToolLoading: options.dshToolLoading }),
    ...(options.toolCatalogProfile === undefined
      ? {}
      : { toolCatalogProfile: options.toolCatalogProfile }),
    ...(interactive
      ? {
          onProgress: renderSetupProgress,
          chooseToolPack: (signal?: AbortSignal) =>
            chooseInteractiveToolPack(options.accessible, signal),
        }
      : {}),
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
