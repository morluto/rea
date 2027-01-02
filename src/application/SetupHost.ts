import { omitEnvironmentSettings } from "../process/snapshotEnvironment.js";
import { userConfigRegistrationFallback } from "./UserConfigurationLocation.js";
import {
  isClientConfigurationCleanupFailure,
  retryClientConfigurationCleanup,
} from "./ClientConfigurationCleanup.js";
import { access } from "node:fs/promises";

import {
  ArtifactResourceScope,
  ArtifactReaderFailure,
  AnalysisCleanupLeaseGroup,
  type AnalysisCleanupLease,
} from "../resources/index.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import {
  cliInvocation,
  currentClientRegistrationCommand,
  defaultClientRegistrationBlocker,
} from "./ClientRegistrationIdentity.js";
import { supportsNodeVersion } from "../domain/runtimeSupport.js";
import { SUPPORTED_NODE_VERSION_PROSE } from "../domain/runtimeVersion.js";
import {
  runDoctor,
  systemDoctorHost,
  type DoctorHost,
  type DoctorScope,
} from "./Doctor.js";
import {
  installLinuxHopper,
  LinuxHopperTemporaryCleanupOwner,
  systemLinuxHopperInstallHost,
} from "./LinuxHopper.js";
import { installMacHopper, systemMacHopperInstallHost } from "./MacHopper.js";
import { linuxHopperReleaseCacheDirectory } from "./LinuxHopperCacheDirectory.js";
import {
  clientEvidencePaths,
  resolveSupportedClients,
  type SetupClient,
} from "./SupportedClients.js";
import {
  skillDestinations,
  canonicalSkillNeedsInstall,
  installCanonicalSkill,
  validateCanonicalSkillDirectories,
} from "./SetupSkill.js";
import {
  clientConfigurationAligned,
  ClientConfigurationCleanupRollbackFailure,
  configureClientConfiguration,
  inspectClientConfiguration,
} from "./SetupClientConfiguration.js";
import {
  clientConfigurationPartialWrite,
  failedConfigurationMessage,
  partialWriteDetail,
} from "./SetupClients.js";
import {
  setupInstallFailure,
  setupInstallerDiagnostic,
  type SetupHopperInstallResult,
} from "./SetupInstallFailure.js";
import {
  explicitSetupRegistrationEnvironment,
  providerRegistrationEnvironment,
} from "./SetupRegistrationEnvironment.js";
import type {
  SetupHost,
  SetupInitialState,
  SetupProviderEnvironment,
} from "./SetupTypes.js";
import { SetupCleanupOwner } from "./SetupCleanupOwner.js";
import { bindRegularFileCleanup } from "../process/RegularFileRead.js";
import { CURRENT_ENTRYPOINT_PATH } from "../process/CurrentEntrypointPath.js";
import { analysisProviderSelectorSchema } from "../domain/providerSelection.js";
import { systemDesktopBuildSetupHost } from "../desktop/DesktopBuildSetupHost.js";
import { clientEnvironment } from "./SetupPlan.js";
import { errorMessage } from "../kernel/errorMessage.js";

/**
 * The launcher setup registers, and why it must not be registered when it
 * exists only inside one MSIX package's private storage.
 */
const setupRegistration = (
  platform: NodeJS.Platform,
  homeDirectory: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): Pick<SetupHost, "registrationCommand" | "registrationCommandBlocker"> => {
  const registrationCommand = currentClientRegistrationCommand({
    platform,
    entrypointPath: CURRENT_ENTRYPOINT_PATH,
    environment,
  });
  const registrationCommandBlocker = defaultClientRegistrationBlocker(
    registrationCommand,
    platform,
    homeDirectory,
    environment,
  );
  return registrationCommandBlocker === undefined
    ? { registrationCommand }
    : { registrationCommand, registrationCommandBlocker };
};

export const filterClientsNeedingConfigure = async (
  host: SetupHost,
  detectedClients: readonly SetupClient[],
  environment: Parameters<typeof clientEnvironment>[0],
  command: readonly string[],
): Promise<readonly SetupClient[]> => {
  const needs = await Promise.all(
    detectedClients.map((client) =>
      host.clientNeedsConfigure(
        client,
        clientEnvironment(environment, client),
        command,
      ),
    ),
  );
  return detectedClients.filter((_, index) => needs[index]);
};

export const hostRemediation = (host: SetupHost): string | undefined =>
  supportsNodeVersion(host.nodeVersion)
    ? undefined
    : `Install ${SUPPORTED_NODE_VERSION_PROSE} and rerun setup.`;

export const elevatedSetupNotice = (
  environment: Readonly<NodeJS.ProcessEnv>,
  userId: number | undefined,
  homeDirectory: string,
  command: string,
): string | undefined => {
  const person = environment.SUDO_USER;
  return userId === 0 &&
    person !== undefined &&
    person !== "" &&
    person !== "root"
    ? `Setup was started with sudo, so it runs as the administrator account (root) and uses the agent settings in ${homeDirectory}. The agents you use as ${person} may not get REA, or may not be able to change their settings afterwards. To set up your own agents, run \`${command} setup\` without sudo.`
    : undefined;
};

export const systemSetupHost = (
  selectedDoctorHost: DoctorHost | undefined = undefined,
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  savedDefaults?: ReadonlySet<string>,
): SetupHost => {
  const doctorHost =
    selectedDoctorHost ??
    systemDoctorHost({ environment, registrationScope: "user" });
  const platform = doctorHost.platform;
  const { homeDirectory } = doctorHost;
  const macHopperHost =
    platform === "darwin"
      ? systemMacHopperInstallHost(homeDirectory, environment, () =>
          doctorHost.macosVersion(),
        )
      : undefined;
  const resources = new ArtifactResourceScope();
  const linuxDistribution = () => doctorHost.linuxDistribution();
  const linuxHopperHost = systemLinuxHopperInstallHost(
    environment,
    linuxDistribution,
  );
  const pendingLinuxHopperCleanup = new LinuxHopperTemporaryCleanupOwner();
  const macCleanup = {
    rejectedPrefix: "Hopper host cleanup failed",
    close: async () => macHopperHost?.close?.(),
  };
  const temporaryCleanup = {
    rejectedPrefix: "Linux Hopper cleanup retry failed",
    close: () => pendingLinuxHopperCleanup.retry(linuxHopperHost.cleanup),
  };
  const publisherCleanup = {
    rejectedPrefix: "Linux Hopper publisher cleanup failed",
    close: async () => {
      await linuxHopperHost.close?.();
    },
  };
  const setupInvocation = cliInvocation(
    environment,
    platform,
    PRODUCT_IDENTITY.packageSpecifier,
  );
  const elevated = elevatedSetupNotice(
    environment,
    process.getuid?.(),
    homeDirectory,
    setupInvocation,
  );
  const registration = setupRegistration(platform, homeDirectory, environment);
  const cleanup = new SetupCleanupOwner([
    macCleanup,
    {
      rejectedPrefix: "Doctor host cleanup failed",
      close: async () => doctorHost.close?.(),
    },
    temporaryCleanup,
    publisherCleanup,
    { close: () => resources.close() },
  ]);
  return {
    platform,
    architecture: doctorHost.architecture,
    homeDirectory,
    ...(platform === "linux"
      ? {
          linuxHopperReleaseCache:
            linuxHopperReleaseCacheDirectory(environment),
        }
      : {}),
    skillDestinations: (clientIds) =>
      skillDestinations(homeDirectory, clientIds, environment, platform),
    ...registration,
    cliInvocation: setupInvocation,
    ...(elevated === undefined ? {} : { elevatedSetupNotice: elevated }),
    nodeVersion: process.versions.node,
    macosVersion: () => doctorHost.macosVersion(),
    linuxDistribution,
    close: () => cleanup.close(),
    initialSetupState: async (
      scope?: DoctorScope,
    ): Promise<SetupInitialState> => {
      const diagnosis = await runDoctor(undefined, doctorHost, scope);
      const hopperSetting =
        diagnosis.staticProviderSettings?.HOPPER_LAUNCHER_PATH;
      const providerEnvironment: SetupProviderEnvironment = {
        ...omitEnvironmentSettings(
          {
            ...providerRegistrationEnvironment(
              diagnosis.providerInspections ?? [],
            ),
            ...(diagnosis.hopperPath === undefined ||
            hopperSetting?.source === "config"
              ? {}
              : { HOPPER_LAUNCHER_PATH: diagnosis.hopperPath }),
            ...explicitSetupRegistrationEnvironment(environment),
          },
          savedDefaults,
        ),
        ...(savedDefaults !== undefined && savedDefaults.size > 0
          ? userConfigRegistrationFallback(environment, platform)
          : {}),
      };
      const requestedProvider = analysisProviderSelectorSchema.safeParse(
        environment.REA_ANALYSIS_PROVIDER,
      );
      return {
        ...(diagnosis.hopperPath === undefined
          ? {}
          : { hopperPath: diagnosis.hopperPath }),
        ...(diagnosis.hopperPath !== undefined &&
        (hopperSetting === undefined
          ? diagnosis.hopperPath === environment.HOPPER_LAUNCHER_PATH
          : hopperSetting.source !== "auto")
          ? { hopperLauncherConfigured: true }
          : {}),
        providerConfigured:
          diagnosis.hopperPath !== undefined ||
          diagnosis.providerInspections?.some(
            ({ configured }) => configured,
          ) === true ||
          providerEnvironment.REA_JEB_MCP_URL !== undefined ||
          (requestedProvider.success && requestedProvider.data !== "auto"),
        providerEnvironment,
        doctor: diagnosis,
      };
    },
    installHopper: (replaceExisting, signal) =>
      resources.run<SetupHopperInstallResult>(async () => {
        const publisher = platform === "linux" ? publisherCleanup : macCleanup;
        const cancellation = signal === undefined ? {} : { signal };
        cleanup.admit(publisher);
        try {
          if (platform === "linux") {
            const result = await installLinuxHopper(
              linuxHopperHost,
              cancellation,
            );
            if (result.cleanupFailure !== undefined) {
              pendingLinuxHopperCleanup.retain(result.cleanupFailure);
              cleanup.admit(temporaryCleanup);
            }
            if (result.status === "installed")
              return { status: "installed", launcherPath: result.launcherPath };
            const failure = setupInstallFailure(result.reason, {
              packageFailure: result.packageFailure,
              platform: "linux",
              download: result.download,
              distribution: result.distribution,
              invocation: setupInvocation,
            });
            const detail =
              result.download !== undefined
                ? undefined
                : (result.verificationFailure?.message ??
                  result.pythonRuntimeFailure?.message ??
                  (result.operationFailure === undefined
                    ? undefined
                    : `${result.operationFailure.operation}${result.operationFailure.path === undefined ? "" : ` at ${result.operationFailure.path}`}: ${result.operationFailure.systemCode === undefined ? "" : `${result.operationFailure.systemCode}: `}${result.operationFailure.detail}`));
            return detail !== undefined
              ? {
                  ...failure,
                  remediation: `${detail} ${failure.remediation}`,
                }
              : failure;
          }
          if (macHopperHost === undefined)
            return setupInstallFailure("unsupported_host", {
              invocation: setupInvocation,
            });
          const result = await installMacHopper(
            { replaceExisting, ...cancellation },
            macHopperHost,
          );
          if (result.status === "installed")
            return {
              status: "installed",
              launcherPath: result.launcherPath,
              ...(result.openFailure === undefined
                ? {}
                : {
                    warning: `Hopper was installed, but macOS could not open it: ${result.openFailure}. Open ${result.launcherPath} manually to complete first-run setup.`,
                  }),
              ...(result.cleanupFailure === undefined
                ? {}
                : { cleanupFailure: result.cleanupFailure }),
            };
          const failure = setupInstallFailure(result.reason, {
            download: result.download,
            invocation: setupInvocation,
          });
          const diagnostic = setupInstallerDiagnostic(result.diagnostic);
          return {
            ...failure,
            remediation: [
              failure.remediation,
              ...(diagnostic === undefined
                ? []
                : [`Installer detail: ${diagnostic}`]),
              ...(result.cleanupFailure === undefined
                ? []
                : [result.cleanupFailure]),
            ].join(" "),
          };
        } finally {
          cleanup.admit(publisher);
        }
      }),
    detectedClients: detectClients,
    supportedClients: () =>
      resolveSupportedClients(
        homeDirectory,
        platform,
        environment,
        undefined,
        resources,
      ),
    ...clientConfigurationOperations(
      resources,
      doctorHost.resolveProviderRequestBudget,
      platform,
      environment,
    ),
    skillNeedsInstall: (clientIds) =>
      canonicalSkillNeedsInstall(
        homeDirectory,
        clientIds,
        environment,
        platform,
        resources,
      ),
    validateSkillDirectories: (clientIds) =>
      validateCanonicalSkillDirectories(
        homeDirectory,
        clientIds,
        environment,
        platform,
      ),
    installSkill: (clientIds) =>
      installCanonicalSkill(
        homeDirectory,
        clientIds,
        environment,
        platform,
        undefined,
        resources,
      ),
    doctor: (scope) => runDoctor(undefined, doctorHost, scope),
    desktopBuild: desktopBuildHost(doctorHost, environment, resources),
  };
};

const desktopBuildHost = (
  doctorHost: DoctorHost,
  environment: Readonly<NodeJS.ProcessEnv>,
  resources: ArtifactResourceScope,
) =>
  systemDesktopBuildSetupHost(
    environment,
    doctorHost.platform,
    doctorHost.clientRegistrations,
    resources,
  );

const clientConfigurationOperations = (
  resources: ArtifactResourceScope,
  resolveProviderRequestBudget: DoctorHost["resolveProviderRequestBudget"],
  platform: NodeJS.Platform,
  launcherEnvironment: Readonly<NodeJS.ProcessEnv>,
) => ({
  configureClient: (
    client: SetupClient,
    providerEnvironment: SetupProviderEnvironment,
    command: readonly string[],
  ) =>
    runClientConfigurationOperation(resources, async () =>
      client.format === "unsupported"
        ? { status: "skipped" as const }
        : configureClientConfiguration(
            client,
            providerEnvironment,
            command,
            resolveProviderRequestBudget,
            platform,
            launcherEnvironment,
          ),
    ),
  clientNeedsConfigure: (
    client: SetupClient,
    providerEnvironment: SetupProviderEnvironment,
    command: readonly string[],
  ) =>
    runClientConfigurationOperation(resources, async () =>
      client.format === "unsupported"
        ? false
        : !(await clientConfigurationAligned(
            client,
            providerEnvironment,
            command,
            resolveProviderRequestBudget,
            platform,
            launcherEnvironment,
          )),
    ),
  inspectClientConfiguration: (
    client: SetupClient,
    providerEnvironment: SetupProviderEnvironment,
    command: readonly string[],
  ) =>
    runClientConfigurationOperation(resources, () =>
      inspectClientConfiguration(
        client,
        providerEnvironment,
        command,
        resolveProviderRequestBudget,
        platform,
        launcherEnvironment,
      ),
    ),
});

const runClientConfigurationOperation = async <Value>(
  resources: ArtifactResourceScope,
  operation: () => Promise<Value>,
): Promise<Value> => {
  try {
    return await resources.run(async () => {
      try {
        return await operation();
      } catch (cause: unknown) {
        if (!isClientConfigurationCleanupFailure(cause)) throw cause;
        const cleanup = await retryClientConfigurationCleanup(cause, resources);
        const rollback = cleanup.failures.find(
          (failure) =>
            failure instanceof ClientConfigurationCleanupRollbackFailure,
        );
        const rollbackMessage =
          rollback instanceof ClientConfigurationCleanupRollbackFailure
            ? ` ${failedConfigurationMessage(rollback.configurationFailure)}`
            : "";
        const partialWrite = clientConfigurationPartialWrite(cause);
        const partialMessage =
          partialWrite === undefined
            ? ""
            : ` ${partialWriteDetail(partialWrite)}`;
        throw configurationCleanupError(
          `Could not safely access client configuration at ${cause.path}: ${errorMessage(cleanup.primary)}.${rollbackMessage}${partialMessage}`,
          cause,
          cleanup.cleanup,
          cleanup.cleanupLeases,
          partialWrite,
        );
      }
    });
  } catch (cause: unknown) {
    if (cause instanceof ArtifactReaderFailure) {
      const partialWrite = clientConfigurationPartialWrite(cause);
      throw configurationCleanupError(
        partialWrite === undefined || cause.message.includes(partialWrite.path)
          ? cause.message
          : `${cause.message} ${partialWriteDetail(partialWrite)}`,
        cause,
        cause.cleanup,
        undefined,
        partialWrite,
      );
    }
    throw cause;
  }
};

const configurationCleanupError = (
  message: string,
  cause: unknown,
  cleanup:
    | { readonly reason: string; readonly resources: readonly string[] }
    | undefined,
  leases?: readonly AnalysisCleanupLease[],
  partialWrite?: ReturnType<typeof clientConfigurationPartialWrite>,
): ConfigurationError => {
  const error = new ConfigurationError(message, {
    cause,
    settings: [{ setting: "client configuration", constraint: message }],
    ...(cleanup === undefined ? {} : { cleanup }),
  });
  if (partialWrite !== undefined)
    Reflect.set(error, "partialWrite", partialWrite);
  if (leases !== undefined) new AnalysisCleanupLeaseGroup(error, leases);
  else bindRegularFileCleanup(cause, error);
  return error;
};

const detectClients = async (
  candidates: readonly SetupClient[],
): Promise<readonly SetupClient[]> => {
  const detected: SetupClient[] = [];
  for (const candidate of candidates) {
    if (
      candidate.configPathError !== undefined ||
      candidate.registrationApplicability === true
    )
      continue;
    if (await clientEvidencePresent(candidate)) detected.push(candidate);
  }
  return detected;
};

const clientEvidencePresent = async (client: SetupClient): Promise<boolean> => {
  for (const path of clientEvidencePaths(client))
    if (await exists(path)) return true;
  return false;
};

const exists = async (path: string): Promise<boolean> => {
  try {
    await access(path);
    return true;
  } catch (cause: unknown) {
    void cause;
    return false;
  }
};
