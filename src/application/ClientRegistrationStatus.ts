import {
  claudeCodeMcpBlock,
  readClaudeCodeMcpPolicy,
} from "./ClaudeCodeMcpPolicy.js";
import {
  qwenMcpRegistrationBlock,
  qwenMcpWorkspacePath,
  readQwenMcpSettings,
} from "./QwenMcpSettings.js";
import {
  clientProjectConfigurationPaths,
  type ProjectRootLookupFailure,
} from "./SupportedClientLocations.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { readClientPolicyBlock } from "./GeminiClientSettings.js";
import {
  throwCleanupFailure,
  contributingRegistrationSource,
  hasProjectRegistrationContribution,
  inlineRegistrationOrigins,
  readConfigurationFile,
  readEffectiveClientRegistrationConfiguration,
  resolveClientProjectConfiguration,
  type ClientRegistrationScope,
  type EffectiveClientRegistrationConfiguration,
} from "./ClientConfigurationFiles.js";
import {
  claudeCodeProjectReenableGuidance,
  effectiveClientServer,
  clientConfigurationHasRequiredVersion,
  type ClientConfigurationDocument,
} from "./ClientConfigurationDocument.js";
import { lstat, stat } from "node:fs/promises";
import { err, ok, type Result } from "../domain/result.js";

import { doctorShellArgument } from "./DoctorShellArgument.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { CURRENT_ENTRYPOINT_PATH } from "../process/CurrentEntrypointPath.js";
import type { McpToolTimeoutInputs } from "../config/mcpStartupPolicy.js";
import {
  clientDeadlineAdvisories,
  planClientDeadlines,
  type ClientDeadlinePlan,
} from "./ClientDeadlines.js";
import {
  cliInvocation,
  inspectClientRegistrationCommand,
  managedClientLauncher,
  matchesNixProfile,
  selectedNixProfile,
  transientClientLauncherPaths,
  type ClientRegistrationCommandFacts,
  type ClientRegistrationCommandIdentity,
} from "./ClientRegistrationIdentity.js";
import {
  clientDeadlines,
  clientEvidencePaths,
  clientOwnershipEvidencePaths,
  manualRegistrationRemediation,
  resolveSupportedClients,
  tccDisclaimingClientDisplayName,
} from "./SupportedClients.js";
import type { ClientSystemPaths, SetupClient } from "./SupportedClients.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import { dshDocument } from "./DshCordisPatch.js";
import {
  clientRegistrationCommandLookup,
  clientRegistrationEnvironment,
  clientRegistrationEnvironmentDetailsWithBudget,
  recordedProviderSettings,
  registrationRecordsSetting,
} from "./ClientRegistrationEnvironment.js";
import type { ProviderRequestBudgetResolver } from "./ClientRegistrationEnvironment.js";
import type {
  OwnedProviderSetting,
  RecordedProviderSettings,
} from "../ports/DesktopBuildHost.js";
import type { ArtifactResourceScope } from "../resources/index.js";

import {
  clientRegistrationActivation,
  clientRegistrationOwnership,
  parseClientRegistrationPolicy,
  clientRegistrationOwnershipRemediation,
  setupPreservedActivation,
  type ClientRegistration,
} from "./ClientRegistration.js";
import { admitClientStdioConnection } from "./ClientRegistrationConnection.js";
import type { ConfigurationError } from "../domain/configurationErrors.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { isMissingPathError } from "../filesystem/isMissingPathError.js";
import { isEnoentError } from "./ClientConfigPath.js";

interface ClientRegistrationStatusBase {
  readonly client: string;
  readonly config_path: string;
  readonly project_directory?: string;
  readonly scope?: ClientRegistrationScope;
  readonly launcher_scope?: ClientRegistrationScope;
  readonly command_identity: ClientRegistrationCommandIdentity;
  readonly package_reference?: string;
  readonly advisory?: string;
  readonly migration_advisory?: string;
  readonly provider_settings?: RecordedProviderSettings;
  readonly records_hopper_launcher?: true;
  readonly manual_conflict?: "shared_disabled_activation";
}

type RegistrationCommand = readonly [string, ...string[]];

export type ClientRegistrationStatus = ClientRegistrationStatusBase &
  (
    | {
        readonly command: RegistrationCommand;
        readonly state: "aligned";
        readonly remediation: null;
      }
    | {
        readonly command: RegistrationCommand;
        readonly state: "stale";
        readonly remediation: string;
      }
    | {
        readonly command: RegistrationCommand | readonly [];
        readonly state: "unknown";
        readonly remediation: string;
      }
    | {
        readonly command: readonly [];
        readonly state: "missing" | "invalid" | "manual";
        readonly remediation: string;
      }
  );

interface ClientRegistrationReadOptions {
  readonly platform: NodeJS.Platform;
  readonly environment?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly systemPaths?: ClientSystemPaths;
  readonly resources?: ArtifactResourceScope;
  readonly selectedClientIds?: readonly string[];
  readonly evidence?: "readiness" | "ownership";
  readonly scope?: "user" | "all";
  readonly claudeProjectDirectory?: string;
  readonly resolveProviderRequestBudget?: ProviderRequestBudgetResolver;
  readonly providerSettings?: Readonly<Record<string, string>>;
  readonly ownedProviderSetting?: OwnedProviderSetting;
  readonly observeProbeSetting?: (
    client: string,
    name: string,
    value: string,
  ) => void;
}

export interface ClientRegistrationInspection {
  readonly status: ClientRegistrationStatus;
  readonly activation: "enabled" | "disabled" | "unknown";
  readonly readOnlyRegistration?: true;
  readonly client: SetupClient;
}

export const readClientRegistrationStatuses = async (
  home: string,
  currentCommandPath: string | undefined = CURRENT_ENTRYPOINT_PATH,
  options: ClientRegistrationReadOptions,
): Promise<readonly ClientRegistrationStatus[]> =>
  (
    await readClientRegistrationInspections(home, currentCommandPath, options)
  ).map(({ status }) => status);

const runningRegistrationView = (
  configuration: EffectiveClientRegistrationConfiguration,
): EffectiveClientRegistrationConfiguration => {
  const path = configuration.overridingConfigPath;
  if (path === undefined) return configuration;
  const { scope: _scope, ...facts } = configuration;
  const view = { ...facts, configPath: path };
  const activation = configuration.overridingActivationPath;
  const launcher = configuration.overridingLauncherPath;
  if (activation !== undefined) {
    delete view.activationScope;
    view.activationConfigPath = activation;
  }
  if (launcher !== undefined) {
    delete view.launcherScope;
    view.launcherConfigPath = launcher;
  }
  return view;
};

export const readClientRegistrationInspections = async (
  home: string,
  currentCommandPath: string | undefined = CURRENT_ENTRYPOINT_PATH,
  options: ClientRegistrationReadOptions,
): Promise<readonly ClientRegistrationInspection[]> => {
  const inspections: ClientRegistrationInspection[] = [];
  const cwd =
    options.scope === "user" || options.platform !== HOST_PLATFORM.platform
      ? undefined
      : process.cwd();
  const environment = options.environment ?? process.env;
  const nixProfile = selectedNixProfile(
    currentCommandPath,
    environment,
    options.platform,
  );
  const setupCommand = `${nixProfile === undefined ? cliInvocation(environment, options.platform) : doctorShellArgument(nixProfile, options.platform)} setup`;
  const preferManaged =
    nixProfile !== undefined ||
    managedClientLauncher(currentCommandPath, environment, options.platform) !==
      undefined;
  for (let client of await resolveSupportedClients(
    home,
    options.platform,
    options.environment,
    options.systemPaths,
    options.resources,
  )) {
    if (
      options.evidence === "ownership" &&
      client.registrationOwner !== undefined
    )
      continue;
    let migrationAdvisory: string | undefined;
    let caution = client.inlineConfiguration?.caution;
    let selectedProjectDirectory: string | undefined;
    const record = (
      status: ClientRegistrationStatus,
      activation: ClientRegistrationInspection["activation"] = "unknown",
      readOnlyRegistration = false,
    ): void => {
      const withMigration =
        migrationAdvisory === undefined
          ? status
          : { ...status, migration_advisory: migrationAdvisory };
      const withCaution =
        caution === undefined || status.remediation?.includes(caution) === true
          ? withMigration
          : withMigration.state === "aligned"
            ? {
                ...withMigration,
                advisory: [status.advisory, caution].filter(Boolean).join(" "),
              }
            : {
                ...withMigration,
                remediation: [status.remediation, caution]
                  .filter(Boolean)
                  .join(" "),
              };
      inspections.push({
        status:
          selectedProjectDirectory === undefined
            ? withCaution
            : { ...withCaution, project_directory: selectedProjectDirectory },
        activation,
        client,
        ...(readOnlyRegistration ? { readOnlyRegistration: true } : {}),
      });
    };
    let selectedConfigPath = client.configPath;
    let selectedScope: ClientRegistrationScope | undefined;
    const recordUnavailable = (
      state: "missing" | "invalid" | "manual" | "unknown",
      {
        path = selectedConfigPath,
        scope = selectedScope,
        commandIdentity = "unknown",
        message = remediation(
          client,
          path,
          scope,
          setupCommand,
          state === "missing" ? "add" : "refresh",
          selectedProjectDirectory,
        ),
      }: {
        readonly path?: string;
        readonly scope?: ClientRegistrationScope | undefined;
        readonly commandIdentity?: ClientRegistrationCommandIdentity;
        readonly message?: string;
      } = {},
    ): void =>
      record({
        client: client.name,
        config_path: path,
        ...(scope === undefined ? {} : { scope }),
        command: [],
        command_identity: commandIdentity,
        state,
        remediation: message,
      });
    const selected = options.selectedClientIds?.includes(client.name) === true;
    if (client.configPathError !== undefined) {
      recordUnavailable("unknown", {
        message: client.configPathError,
      });
      continue;
    }
    const workspace =
      client.name === "claude_code"
        ? (options.claudeProjectDirectory ?? cwd)
        : cwd;
    const project = await resolveClientProjectConfiguration(client, workspace, {
      environment: options.environment ?? process.env,
      platform: options.platform,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const presence = await clientEvidencePresent(client, {
      selected,
      ownership: options.evidence === "ownership",
      projectDirectory: project?.projectDirectory,
      platform: options.platform,
    });
    if (!presence.ok) {
      record({
        client: client.name,
        config_path: presence.error.path,
        command: [],
        command_identity: "unknown",
        ...("kind" in presence.error ? { scope: presence.error.scope } : {}),
        state: "kind" in presence.error ? "unknown" : "invalid",
        remediation: presence.error.detail,
      });
      continue;
    }
    if (!presence.value) continue;
    const manualRemediation = manualRegistrationRemediation(client.name);
    if (client.format === "unsupported") {
      if (manualRemediation !== undefined)
        recordUnavailable("manual", {
          path: client.markerPath ?? client.configPath,
          message: manualRemediation,
        });
      continue;
    }
    try {
      if (client.retiredConfigPaths !== undefined)
        migrationAdvisory = await retiredRegistrationAdvisory(
          client.retiredConfigPaths,
          client,
          setupCommand,
          currentCommandPath,
          options.resources,
        );
      const managed = await readClaudeCodeMcpPolicy(
        client.claudeCodeManaged,
        options.resources,
      );
      if (!managed.ok) {
        throwCleanupFailure(managed.error, options.resources);
        recordUnavailable("invalid", {
          path: managed.error.path,
          message: managed.error.detail,
        });
        continue;
      }
      const controlled = claudeCodeMcpBlock(managed.value, undefined);
      if (controlled !== undefined) {
        recordUnavailable("manual", {
          path: controlled.path,
          message: controlled.reason,
        });
        continue;
      }
      const configuration = await readEffectiveClientRegistrationConfiguration(
        client,
        options.resources,
        options.platform,
        project === undefined ||
          client.name !== "claude_code" ||
          options.scope !== "user"
          ? project
          : { ...project, claudeLocalOnly: true },
      );
      if (!configuration.ok) {
        const { error } = configuration;
        selectedProjectDirectory = error.projectDirectory;
        throwCleanupFailure(error, options.resources);
        recordUnavailable(
          error.kind === "unresolved" || error.kind === "unknown_project_root"
            ? "unknown"
            : "invalid",
          {
            path: error.path,
            scope: error.scope === "project" ? "project" : undefined,
            message:
              error.scope === "project" && error.kind !== "unknown_project_root"
                ? `${error.detail} REA setup writes only user-level configuration and does not modify project-scoped configuration at ${error.path}. Repair or remove ${error.path}, then rerun rea doctor.`
                : error.detail,
          },
        );
        continue;
      }
      selectedProjectDirectory = configuration.value.projectDirectory;
      if (
        client.name === "claude_code" &&
        selectedProjectDirectory !== undefined
      )
        client = {
          ...client,
          claudeProject: {
            directory: selectedProjectDirectory,
            mode: "effective",
          },
        };
      caution = configuration.value.upperLayerCaution;
      let effective = runningRegistrationView(configuration.value);
      let qwenBlock: string | undefined;
      let qwenReadOnly = false;
      let qwenApprovalUnknown = false;
      if (client.qwenMcpSettings !== undefined) {
        const qwen = await readQwenMcpSettings(
          client.qwenMcpSettings,
          effective.document,
          cwd,
          options.resources,
        );
        if (!qwen.ok) {
          throwCleanupFailure(qwen.error, options.resources);
          recordUnavailable("invalid", {
            path: qwen.error.path,
            message: qwen.error.detail,
          });
          continue;
        }
        qwenBlock = qwenMcpRegistrationBlock(qwen.value);
        if (qwen.value.exclusion !== undefined && qwenBlock !== undefined) {
          recordUnavailable("manual", {
            path: qwen.value.exclusion.path,
            message: qwenBlock,
          });
          continue;
        }
        const selectedLayer = qwen.value.selected;
        qwenApprovalUnknown = selectedLayer?.fromWorkspace === true;
        if (selectedLayer !== undefined && selectedLayer.scope !== "user") {
          qwenReadOnly = true;
          effective = {
            document: selectedLayer.document,
            configPath: selectedLayer.path,
            launcherConfigPath: selectedLayer.path,
            declarations: [],
            ...(selectedLayer.scope === "project"
              ? { scope: "project", launcherScope: "project" }
              : {}),
          };
        }
      }
      const {
        document: parsed,
        configPath,
        scope,
        launcherScope,
        launcherConfigPath,
      } = effective;
      const launcherPath = launcherConfigPath ?? configPath;
      const launcherRegistrationScope = launcherScope ?? scope;
      selectedConfigPath = configPath;
      selectedScope = scope;
      const reportsAbsence =
        selected || client.registrationApplicability !== true;
      if (parsed === undefined) {
        if (client.name === "vibe") {
          const envPolicy = await readClientPolicyBlock(
            client,
            undefined,
            undefined,
            options.resources,
            options.environment ?? process.env,
          );
          if (envPolicy.ok && envPolicy.value !== undefined) {
            recordUnavailable("manual", {
              message: envPolicy.value,
            });
            continue;
          }
        }
        if (reportsAbsence) recordUnavailable("missing");
        continue;
      }
      const raw = effectiveClientServer(parsed, PRODUCT_IDENTITY.mcpServerKey);
      const policy =
        client.claudeCodeManaged !== undefined
          ? ok(claudeCodeMcpBlock(managed.value, raw)?.reason)
          : client.qwenMcpSettings !== undefined
            ? ok(undefined)
            : await readClientPolicyBlock(
                client,
                parsed,
                undefined,
                options.resources,
                options.environment ?? process.env,
                options.platform,
              );
      if (!policy.ok) {
        throwCleanupFailure(policy.error, options.resources);
        recordUnavailable("invalid", {
          message: policy.error.detail,
        });
        continue;
      }
      const policyBlock = policy.value;
      const clientMcpDisabled =
        (client.name === "mastracode" || client.name === "vibe") &&
        policyBlock !== undefined;
      if (raw === undefined) {
        if (client.name === "vibe" && policyBlock !== undefined) {
          recordUnavailable("manual", {
            message: policyBlock,
          });
          continue;
        }
        const editabilityError =
          parsed.dialect === "dsh"
            ? dshDocument(parsed.document).editabilityError
            : undefined;
        if (editabilityError !== undefined) {
          recordUnavailable("invalid", {
            message: editabilityError.message,
          });
          continue;
        }
        if (reportsAbsence) recordUnavailable("missing");
        continue;
      }
      const effectiveClient: SetupClient =
        parsed.dialect === "zcode_fallback"
          ? {
              ...client,
              configPath,
              configPaths: [configPath],
              format: "zcode_fallback",
            }
          : client;
      const parsedRegistration = parseClientRegistrationPolicy(
        raw,
        effectiveClient,
      );
      if (!parsedRegistration.ok) {
        const commandIdentity = clientRegistrationOwnership(
          raw,
          client,
          currentCommandPath,
          { document: parsed, environment: options.environment ?? process.env },
        );
        record(
          invalidRegistrationStatus(
            client,
            effective,
            parsedRegistration.error,
            commandIdentity,
          ),
        );
        continue;
      }
      const registration = parsedRegistration.value;
      const command: RegistrationCommand = [
        registration.command,
        ...registration.args,
      ];
      const commandFacts = inspectClientRegistrationCommand(
        command,
        currentCommandPath,
        clientRegistrationCommandLookup(
          raw,
          client,
          options.environment ?? process.env,
          parsed.environmentKey,
        ),
      );
      const transientPaths = transientClientLauncherPaths(
        command,
        options.environment ?? process.env,
        options.platform,
      );
      const nativeApplicability = admitClientStdioConnection(raw, {
        dialect: parsed.dialect,
        profile: client.registrationProfile,
      });
      if (
        !nativeApplicability.ok &&
        nativeApplicability.error.kind === "invalid"
      ) {
        record(
          invalidRegistrationStatus(
            client,
            effective,
            nativeApplicability.error.cause,
            commandFacts.identity,
          ),
        );
        continue;
      }
      if (qwenReadOnly) {
        const environment = clientRegistrationEnvironment(
          parsed,
          client,
          options.platform,
        );
        if (!environment.ok) {
          record(
            invalidRegistrationStatus(
              client,
              effective,
              environment.error,
              commandFacts.identity,
            ),
          );
          continue;
        }
      }
      const deadlines = clientDeadlines(client);
      const registrationEnvironment =
        deadlines.length > 0 || client.name === "lm_studio"
          ? await clientRegistrationEnvironmentDetailsWithBudget(
              parsed,
              client,
              {},
              "effective",
              deadlines.length > 0
                ? options.resolveProviderRequestBudget
                : undefined,
              options.platform,
            )
          : undefined;
      if (
        registrationEnvironment !== undefined &&
        !registrationEnvironment.ok
      ) {
        recordUnavailable("invalid", {
          commandIdentity: commandFacts.identity,
          message: registrationEnvironment.error.message,
        });
        continue;
      }
      const packageReference = commandFacts.package?.reference;
      const activation = clientRegistrationActivation(
        registration,
        client,
        parsed,
      );
      const packageVersion = commandFacts.package?.exactVersion;
      const packageVersionDrift =
        packageVersion !== undefined &&
        packageVersion !== PRODUCT_IDENTITY.packageVersion;
      const preservedActivation =
        activation === "disabled"
          ? setupPreservedActivation(
              effectiveClient,
              effectiveClient.format,
              registration,
            )
          : undefined;
      const sharedDisabledConflict = preservedActivation?.key === "enable";
      const piDisabledConflict =
        preservedActivation?.key === "enabled" && scope !== "project";
      const timeoutInputs =
        registrationEnvironment?.ok === true
          ? registrationEnvironment.value.timeoutInputs
          : undefined;
      const deadlinePlans =
        timeoutInputs === undefined
          ? []
          : planClientDeadlines(deadlines, registration, timeoutInputs);
      const alignment = !nativeApplicability.ok
        ? "unknown"
        : registrationAligned({
            registration,
            client: effectiveClient,
            commandFacts,
            nixProfile,
            preferManaged,
            deadlinePlans,
          });
      const observeProbeSetting =
        qwenReadOnly ||
        qwenApprovalUnknown ||
        scope === "project" ||
        hasProjectRegistrationContribution(effective)
          ? undefined
          : options.observeProbeSetting;
      const ampApprovalUnknown =
        client.name === "amp" &&
        scope === "project" &&
        activation === "enabled";
      const duplicates = duplicateServerOwnership(
        parsed,
        effectiveClient,
        currentCommandPath,
        options.environment ?? process.env,
      );
      const effectiveIdentity: ClientRegistrationCommandIdentity =
        commandFacts.identity !== "owned"
          ? commandFacts.identity
          : (duplicates.nonOwned ?? "owned");
      const status = configuredStatus({
        client: effectiveClient,
        command,
        setupCommand,
        commandIdentity: effectiveIdentity,
        state:
          alignment === "unknown" ||
          effectiveIdentity === "unknown" ||
          qwenApprovalUnknown ||
          ampApprovalUnknown
            ? "unknown"
            : activation === "enabled" &&
                clientConfigurationHasRequiredVersion(parsed) &&
                !packageVersionDrift &&
                alignment === "aligned" &&
                effectiveIdentity === "owned" &&
                duplicates.count === 0 &&
                transientPaths.length === 0 &&
                (parsed.dialect !== "dsh" ||
                  dshDocument(parsed.document).ready) &&
                policyBlock === undefined
              ? "aligned"
              : "stale",
        policyRemediation:
          (clientMcpDisabled ? policyBlock : undefined) ??
          qwenBlock ??
          (qwenApprovalUnknown
            ? "Run qwen mcp list in the workspace to check its server approval."
            : undefined) ??
          (nativeApplicability.ok
            ? await missingTransientLauncherRemediation(
                transientPaths,
                commandFacts.identity,
                effectiveClient,
                setupCommand,
              )
            : undefined) ??
          (parsed.dialect !== "dsh" && effectiveIdentity !== "owned"
            ? clientRegistrationOwnershipRemediation(effectiveIdentity, [
                ...new Set([
                  launcherPath,
                  ...inlineRegistrationOrigins(client),
                ]),
              ])
            : undefined) ??
          (!nativeApplicability.ok
            ? nativeApplicability.error.cause.message
            : undefined) ??
          policyBlock ??
          claudeCodeProjectReenableGuidance(parsed) ??
          (packageReference !== undefined &&
          (packageVersionDrift || launcherRegistrationScope === "project")
            ? packageLauncherRemediation(
                packageReference,
                client,
                {
                  path: launcherPath,
                  scope: launcherRegistrationScope,
                  setupCommand,
                  preferManaged,
                },
                packageVersionDrift,
              )
            : alignment === "unknown"
              ? unknownEntryPointRemediation()
              : undefined) ??
          (sharedDisabledConflict
            ? sharedDisabledActivationRemediation()
            : undefined) ??
          (transientPaths.length > 0 && effectiveIdentity === "owned"
            ? `The saved launcher uses a session path (${transientPaths.join(", ")}). ${remediation(effectiveClient, launcherPath, launcherRegistrationScope, setupCommand)}`
            : undefined) ??
          (commandFacts.removedInstallation === "nix"
            ? `The saved launcher points to a REA package removed from the Nix store. ${remediation(effectiveClient, launcherPath, launcherRegistrationScope, setupCommand)}`
            : undefined) ??
          (commandFacts.removedInstallation === "npx" ||
          commandFacts.removedInstallation === "bunx"
            ? `${
                commandFacts.removedInstallation === "npx"
                  ? "The saved launcher is in an npx cache entry that npm has removed."
                  : "The saved REA launcher has disappeared from the Bun cache."
              } ${remediation(effectiveClient, launcherPath, launcherRegistrationScope, nixProfile === undefined ? `npx ${PRODUCT_IDENTITY.packageSpecifier} setup` : setupCommand)}`
            : undefined) ??
          (commandFacts.installation === "other"
            ? `The saved launcher starts another installed ${PRODUCT_IDENTITY.packageName} package or runtime, not the installation running this check. ${remediation(effectiveClient, launcherPath, launcherRegistrationScope, setupCommand)}`
            : undefined) ??
          (duplicates.count > 0
            ? `Multiple "${PRODUCT_IDENTITY.mcpServerKey}" registrations exist in ${configPath}. ${remediation(effectiveClient, configPath, selectedScope, setupCommand)}`
            : undefined),
        activationRemediation: piDisabledConflict
          ? "Open /mcp in Pi and enable the REA server."
          : undefined,
        approvalRemediation: ampApprovalUnknown
          ? "Amp requires approval for workspace MCP servers. Run amp mcp doctor rea in the project to check its approval and connection."
          : undefined,
        packageReference,
        advisory:
          timeoutInputs === undefined
            ? undefined
            : timeoutAdvisory(client, deadlinePlans, timeoutInputs),
        configuration: effective,
        alignmentStale: alignment === "stale",
        providerSettings:
          options.providerSettings === undefined || clientMcpDisabled
            ? undefined
            : recordedProviderSettings(
                parsed,
                client,
                options.providerSettings,
                options.platform,
                options.ownedProviderSetting,
                observeProbeSetting === undefined
                  ? undefined
                  : (name, value) =>
                      observeProbeSetting(client.name, name, value),
              ),
        recordsHopperLauncher:
          tccDisclaimingClientDisplayName(client.name) !== undefined &&
          registrationRecordsSetting(
            parsed,
            client,
            "HOPPER_LAUNCHER_PATH",
            options.platform,
          ) === true,
        activation,
      });
      record(
        sharedDisabledConflict && status.state !== "aligned"
          ? { ...status, manual_conflict: "shared_disabled_activation" }
          : status,
        clientMcpDisabled
          ? "disabled"
          : qwenApprovalUnknown || ampApprovalUnknown
            ? "unknown"
            : activation,
        qwenReadOnly,
      );
    } catch (cause: unknown) {
      if (
        options.resources === undefined &&
        cause instanceof RegularFileCleanupFailure
      )
        throw cause;
      recordUnavailable(isEnoentError(cause) ? "missing" : "invalid");
    }
  }
  return inspections.sort((left, right) =>
    compareUnicodeCodePoints(left.status.client, right.status.client),
  );
};

const duplicateServerOwnership = (
  parsed: ClientConfigurationDocument,
  client: SetupClient,
  currentCommandPath: string | undefined,
  environment: NodeJS.ProcessEnv,
): {
  readonly count: number;
  readonly nonOwned:
    | Exclude<ClientRegistrationCommandIdentity, "owned">
    | undefined;
} => {
  const duplicates =
    parsed.duplicateServers?.[PRODUCT_IDENTITY.mcpServerKey] ?? [];
  let nonOwned: Exclude<ClientRegistrationCommandIdentity, "owned"> | undefined;
  for (const duplicate of duplicates) {
    const identity = clientRegistrationOwnership(
      duplicate,
      client,
      currentCommandPath,
      { document: parsed, environment },
    );
    if (identity === "foreign")
      return { count: duplicates.length, nonOwned: "foreign" };
    if (identity === "unknown") nonOwned ??= "unknown";
  }
  return { count: duplicates.length, nonOwned };
};

const retiredRegistrationAdvisory = async (
  paths: readonly string[],
  client: SetupClient,
  setupCommand: string,
  currentCommandPath: string | undefined,
  resources: ArtifactResourceScope | undefined,
): Promise<string | undefined> => {
  const messages: string[] = [];
  for (const path of paths) {
    const source = await readConfigurationFile(path, client.format, resources);
    if (!source.ok) {
      throwCleanupFailure(source.error, resources);
      messages.push(
        `${source.error.detail} Review that former setup file for an older REA launcher.`,
      );
      continue;
    }
    if (source.value === undefined) continue;
    const name = PRODUCT_IDENTITY.mcpServerKey;
    const row = effectiveClientServer(source.value, name);
    if (
      clientRegistrationOwnership(row, client, currentCommandPath) !== "owned"
    )
      continue;
    messages.push(
      `An earlier REA registration remains in ${path}. Run ${setupCommand} --client ${client.name} to register at ${client.configPath}. If you still use the earlier file, update its ${name} launcher separately. Otherwise, remove that row from ${path} after verifying the new registration.`,
    );
  }
  return messages.length === 0 ? undefined : messages.join(" ");
};

/** A disable that setup preserves is a manual conflict: its remediation
 * must not point at an ineffective setup run. */
const sharedDisabledActivationRemediation = (): string =>
  "This shared registration row carries enable: false, which binds every reader of the shared storage, including ZCode's fallback view. REA preserves that flag, so rea setup will not change this row. Re-enable it with the product that disabled it, or remove enable: false manually, then rerun rea doctor.";
const registrationAligned = ({
  registration,
  client,
  commandFacts,
  nixProfile,
  preferManaged,
  deadlinePlans,
}: {
  readonly registration: ClientRegistration;
  readonly client: SetupClient;
  readonly commandFacts: ClientRegistrationCommandFacts;
  readonly nixProfile: string | undefined;
  readonly preferManaged: boolean;
  readonly deadlinePlans: readonly ClientDeadlinePlan[];
}): "aligned" | "stale" | "unknown" => {
  const { identity } = commandFacts;
  if (identity === "unknown") return "unknown";
  if (identity === "foreign") return "stale";
  if (deadlinePlans.some(({ write }) => write !== undefined)) return "stale";
  if (client.format === "dsh" && registration.serverName !== "rea")
    return "stale";
  if (
    commandFacts.package !== undefined ||
    commandFacts.installation === "other"
  )
    return "stale";
  if (commandFacts.launch === "nix_profile")
    return matchesNixProfile(commandFacts, nixProfile) ? "aligned" : "stale";
  if (commandFacts.launch === "managed_shim")
    return commandFacts.independentFallback === true ? "aligned" : "stale";
  return commandFacts.launch === "runtime_script" && !preferManaged
    ? "aligned"
    : "stale";
};

const remediation = (
  client: SetupClient,
  configPath?: string,
  scope?: ClientRegistrationScope,
  command = `${PRODUCT_IDENTITY.cliBinary} setup`,
  action: "add" | "refresh" = "refresh",
  projectDirectory = client.claudeProject?.directory,
): string => {
  if (scope === "local" && projectDirectory !== undefined)
    return `Run ${command} --client claude_code --scope local --project ${doctorShellArgument(projectDirectory, HOST_PLATFORM.platform)} to refresh this registration, then restart Claude Code.`;
  if (scope === "project") {
    const target = configPath ?? client.configPath;
    return `REA setup writes only user-level client configuration and does not modify project-scoped configuration at ${target}. Update or remove the rea registration in ${target}, then restart the client.`;
  }
  const setupCommand =
    action === "add" ? `${command} --client ${client.name}` : command;
  const inline = inlineRegistrationRemediation(client);
  const repair =
    action === "add" ? "add the REA registration" : "refresh this registration";
  if (client.quitBeforeSetup !== true)
    return `Run ${setupCommand} to ${repair}, then restart the client.${inline}`;
  const name = client.displayName ?? client.name;
  return `Quit ${name} fully, run ${setupCommand} to ${repair}, then start ${name} again. A running ${name} can rewrite its configuration from memory and drop the registration.${inline}`;
};

const inlineRegistrationRemediation = (client: SetupClient): string => {
  const origins = inlineRegistrationOrigins(client);
  const name = PRODUCT_IDENTITY.mcpServerKey;
  return origins.length === 0
    ? ""
    : ` ${origins.join(", ")} also sets the ${name} entry and overrides the client's files; REA does not edit it, so change or remove ${name} there if setup reports that it overrides the registration.`;
};

const unknownEntryPointRemediation = (): string =>
  "The existing registration was retained because its executable identity cannot be verified. Check the registered launcher path, symlink targets and access permissions. Run the installed REA CLI or a supported package runner, then rerun rea doctor; no registration was changed.";

const invalidRegistrationStatus = (
  client: SetupClient,
  configuration: EffectiveClientRegistrationConfiguration,
  error: ConfigurationError,
  commandIdentity: ClientRegistrationCommandIdentity,
): ClientRegistrationStatus => {
  const source = contributingRegistrationSource(configuration, error);
  const path = source?.sourcePath ?? configuration.configPath;
  const scope = source === undefined ? configuration.scope : source.scope;
  const constraints = error.settings
    .map(({ setting, constraint }) => `${setting}: ${constraint}`)
    .join("; ");
  const detail =
    constraints === "" ? error.message : `${error.message}: ${constraints}`;
  return {
    client: client.name,
    config_path: path,
    ...(scope === "project" ? { scope } : {}),
    command: [],
    command_identity: commandIdentity,
    state: "invalid",
    remediation:
      scope === "project"
        ? `${detail}. ${remediation(client, path, scope)}`
        : detail,
  };
};

const missingTransientLauncherRemediation = async (
  paths: readonly string[],
  identity: ClientRegistrationCommandIdentity,
  client: SetupClient,
  setupCommand: string,
): Promise<string | undefined> => {
  if (identity !== "unknown") return undefined;
  for (const path of paths) {
    try {
      await stat(path);
    } catch (cause) {
      if (isEnoentError(cause)) {
        const detail = `The saved session launcher path ${path} is missing.`;
        return client.format === "dsh"
          ? `${detail} Run ${setupCommand} --client dsh to review and refresh the installed REA registration, then restart the client.`
          : `${detail} Launcher ownership is unknown. Back up the client configuration and replace that path with the verified installed interpreter or REA script, then rerun rea doctor and restart the client.`;
      }
    }
  }
  return undefined;
};

const configuredStatus = (input: {
  readonly client: SetupClient;
  readonly command: RegistrationCommand;
  readonly setupCommand: string;
  readonly commandIdentity: ClientRegistrationCommandIdentity;
  readonly state: "aligned" | "stale" | "unknown";
  readonly policyRemediation: string | undefined;
  readonly activationRemediation: string | undefined;
  readonly approvalRemediation: string | undefined;
  readonly packageReference: string | undefined;
  readonly advisory: string | undefined;
  readonly configuration: EffectiveClientRegistrationConfiguration;
  readonly alignmentStale: boolean;
  readonly providerSettings: RecordedProviderSettings | undefined;
  readonly recordsHopperLauncher: boolean;
  readonly activation: "enabled" | "disabled";
}): ClientRegistrationStatus => {
  const {
    client,
    command,
    setupCommand,
    commandIdentity,
    state,
    policyRemediation,
    activationRemediation,
    approvalRemediation,
    packageReference,
    advisory,
    configuration,
    alignmentStale,
    providerSettings,
    recordsHopperLauncher,
    activation,
  } = input;
  const {
    configPath,
    scope,
    launcherScope,
    launcherConfigPath,
    activationScope,
    activationConfigPath,
  } = configuration;
  const base = {
    client: client.name,
    config_path: configPath,
    ...(scope === undefined ? {} : { scope }),
    ...(scope === "project" && launcherScope === "user"
      ? { launcher_scope: "user" as const }
      : {}),
    command,
    command_identity: commandIdentity,
    ...(packageReference === undefined
      ? {}
      : { package_reference: packageReference }),
    ...(providerSettings === undefined
      ? {}
      : { provider_settings: providerSettings }),
    ...(recordsHopperLauncher
      ? { records_hopper_launcher: true as const }
      : {}),
  };
  if (state === "aligned")
    return {
      ...base,
      state,
      remediation: null,
      ...(advisory === undefined ? {} : { advisory }),
    };
  const launcherRepair =
    policyRemediation ??
    (alignmentStale
      ? remediation(
          client,
          launcherConfigPath ?? configPath,
          launcherScope ?? scope,
          setupCommand,
        )
      : undefined);
  const activationRepair =
    activationRemediation ??
    (activation === "disabled" &&
    (scope === "project" ||
      launcherScope === "project" ||
      activationScope === "project")
      ? remediation(
          client,
          activationConfigPath ?? configPath,
          activationScope ?? scope,
          setupCommand,
        )
      : undefined);
  const repairs = [
    ...new Set(
      [launcherRepair, activationRepair, approvalRemediation].filter(
        (message): message is string => message !== undefined,
      ),
    ),
  ];
  return {
    ...base,
    state,
    remediation:
      repairs.length > 0
        ? repairs.join(" ")
        : remediation(client, configPath, scope, setupCommand),
    ...(advisory === undefined ? {} : { advisory }),
  };
};

const timeoutAdvisory = (
  client: SetupClient,
  plans: readonly ClientDeadlinePlan[],
  timeoutInputs: McpToolTimeoutInputs,
): string | undefined => {
  const batchScope =
    timeoutInputs.ghidraDecompileTimeoutMs !== undefined &&
    (timeoutInputs.analysisProvider === "ghidra" ||
      timeoutInputs.analysisProvider === "auto") &&
    plans.some(
      ({ deadline }) =>
        deadline.covers !== "startup" && deadline.progressResets !== true,
    )
      ? "The derived Ghidra deadline is a single-decompile estimate. For multi-function workflows such as batch_decompile, decompile_all or trace_native_values, allow startup plus every attempted function's limit and other work; split calls, reduce trace_native_values max_functions, or select a larger client deadline when needed. Explicit caller deadlines remain unchanged."
      : undefined;
  const advisories = [
    ...clientDeadlineAdvisories(
      client.displayName ?? client.name,
      plans,
      timeoutInputs,
    ),
    ...(batchScope === undefined ? [] : [batchScope]),
  ];
  return advisories.length === 0 ? undefined : advisories.join(" ");
};

const packageLauncherRemediation = (
  packageReference: string,
  client: SetupClient,
  launcher: {
    readonly path: string;
    readonly scope: ClientRegistrationScope | undefined;
    readonly setupCommand: string;
    readonly preferManaged: boolean;
  },
  versionDrift: boolean,
): string => {
  const packageDetail = versionDrift
    ? `requests ${packageReference}, while the current REA CLI package is ${PRODUCT_IDENTITY.packageVersion}`
    : `uses the package runner ${packageReference}`;
  if (launcher.scope === "local")
    return `This registration ${packageDetail}. ${remediation(client, launcher.path, launcher.scope, launcher.setupCommand)}`;
  const setupCommand = `${launcher.setupCommand} --client ${client.name}`;
  if (launcher.scope !== "project")
    return `This registration ${packageDetail}. REA does not resolve package-runner requests during doctor; update the registration with ${setupCommand}, then restart the client.`;
  const repair = launcher.preferManaged
    ? `Run ${setupCommand} to prepare the user-level registration. Replace the launcher in ${launcher.path} with its managed launcher, or remove the project override to use the user-level registration.`
    : `Replace the launcher in ${launcher.path} with the installed JavaScript runtime and REA entry script, or remove the project override and run ${setupCommand} to configure REA at user scope.`;
  return `This project-scoped registration in ${launcher.path} ${packageDetail}. ${repair} Restart the client after making the change.`;
};

const clientEvidencePresent = async (
  client: SetupClient,
  evidence: {
    readonly selected: boolean;
    readonly ownership: boolean;
    readonly projectDirectory: string | undefined;
    readonly platform: NodeJS.Platform;
  },
): Promise<
  Result<
    boolean,
    | ProjectRootLookupFailure
    | { readonly path: string; readonly detail: string }
  >
> => {
  if (evidence.selected) return ok(true);
  if (inlineRegistrationOrigins(client).length > 0) return ok(true);
  const qwen = client.qwenMcpSettings;
  const projectPaths =
    evidence.projectDirectory === undefined
      ? ok([])
      : clientProjectConfigurationPaths(
          client,
          evidence.projectDirectory,
          evidence.platform,
          "discovery",
        );
  if (!projectPaths.ok) return projectPaths;
  const discoveryPaths = new Set(client.discoveryPaths ?? []);
  const paths = [
    ...(client.registrationApplicability === true
      ? [client.configPath, ...(client.configPaths ?? [])]
      : clientEvidencePaths(client)),
    ...projectPaths.value,
    ...(qwen === undefined || evidence.ownership
      ? []
      : [qwen.defaults, qwen.system]),
    ...(qwen !== undefined && evidence.projectDirectory !== undefined
      ? [qwenMcpWorkspacePath(evidence.projectDirectory, evidence.platform)]
      : []),
    ...(evidence.ownership ? clientOwnershipEvidencePaths(client) : []),
  ];
  let unavailable:
    | { readonly path: string; readonly detail: string }
    | undefined;
  for (const path of new Set(paths)) {
    try {
      await (discoveryPaths.has(path) ? stat(path) : lstat(path));
      return ok(true);
    } catch (cause: unknown) {
      if (!isMissingPathError(cause))
        unavailable ??= {
          path,
          detail: `Client configuration evidence at ${path} could not be inspected: ${errorMessage(cause)}. Check file permissions and rerun rea doctor.`,
        };
    }
  }
  return unavailable === undefined ? ok(false) : err(unavailable);
};
