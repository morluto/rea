import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import {
  SUPPORTED_NODE_VERSION_PROSE,
  supportsJavaScriptRuntime,
} from "../domain/runtimeVersion.js";
import {
  hopperHostSupported,
  hopperLauncherDiscovery,
  unsupportedHopperHostAdvice,
} from "../hopperPaths/HopperLauncherDiscovery.js";
import { selectedHomeDirectorySettings } from "../config/homeDirectory.js";
import { ok, err, type Result } from "../domain/result.js";
import { macosMajorVersion } from "../domain/macosVersion.js";
import type { HopperReleaseError } from "./HopperReleaseFeed.js";
import { LINUX_HOPPER_SETUP_HOSTS, supportsReaHost } from "./LinuxHopper.js";
import { linuxHopperReleaseCacheLocationSettings } from "./LinuxHopperCacheDirectory.js";
import {
  DESKTOP_BUILD_PROVIDER_ID,
  isDesktopBuildCheck,
  type DoctorProviderId,
} from "../domain/doctorProviderIds.js";
import type {
  DoctorHost,
  DoctorProviderConfiguration,
  DoctorProviderProbeHost,
  StaticDoctorProviderSettings,
} from "./Doctor.js";
import type {
  DoctorCheck,
  DoctorProviderInspection,
} from "../ports/DoctorProviderInspection.js";
import { settleConcurrent } from "./settleConcurrent.js";

/** Ordered environment diagnostics consumed by the Doctor report assembler. */
export interface DoctorDiagnostics {
  readonly checks: readonly DoctorCheck[];
  readonly hopperPath?: string;
  readonly configuredHopperPath?: string;
  readonly staticProviderSettings?: StaticDoctorProviderSettings;
  readonly providerInspections?: readonly DoctorProviderInspection[];
  readonly providerEnvironment?: Readonly<NodeJS.ProcessEnv>;
}

/** Collect host, provider, and optional-target diagnostics without mutation. */
export const collectDoctorDiagnostics = async (
  target: string | undefined,
  host: DoctorHost,
  clients: readonly string[] = [],
): Promise<DoctorDiagnostics> => {
  const checks: DoctorCheck[] = [nodeCheck(host)];
  const [resolvedHostCheck, providers, targetCheck] = await settleConcurrent([
    hostCheck(host),
    collectProviderDiagnostics(host, clients),
    optionalTargetCheck(target, host),
  ]);
  checks.push(resolvedHostCheck, ...providers.checks);
  if (targetCheck !== undefined) checks.push(targetCheck);
  return { ...providers, checks };
};

const collectProviderDiagnostics = async (
  host: DoctorHost,
  clients: readonly string[],
): Promise<DoctorDiagnostics> => {
  const selection = await host.forProviderDiagnostics?.(clients);
  const providerHost = selection?.host ?? host;
  const configuration = selection?.configuration;
  const configuredHopperFailure = staticProviderFailure(
    configuration,
    "hopper",
    "HOPPER_LAUNCHER_PATH",
  );
  const ilspyFailure = staticProviderFailure(
    configuration,
    "ilspycmd",
    "REA_ILSPY_CMD_PATH",
  );
  const [hopperOutcome, providerInspections, ilspyCheck] =
    await settleConcurrent([
      (async () => {
        if (configuredHopperFailure !== undefined)
          return { hopperFailure: configuredHopperFailure };
        if (!hopperHostSupported(providerHost.platform))
          return { hopperFailure: unsupportedHopperHostCheck(providerHost) };
        const location = await findHopper(providerHost, configuration);
        if (!location.ok) return { hopperFailure: location.error };
        const hopperPath = location.value;
        const [hopperVersionCheck, hopperDemoCheck] = await settleConcurrent([
          optionalHopperVersionCheck(providerHost, hopperPath, configuration),
          optionalHopperDemoCheck(providerHost, hopperPath),
        ]);
        return { hopperPath, hopperVersionCheck, hopperDemoCheck };
      })(),
      Promise.resolve(providerHost.providerInspections?.(clients)),
      ilspyFailure === undefined
        ? optionalIlspyCheck(providerHost)
        : Promise.resolve(ilspyFailure),
    ]);

  const { hopperPath, hopperVersionCheck, hopperDemoCheck, hopperFailure } =
    hopperOutcome;
  const checks = [hopperFailure ?? hopperCheck(providerHost, hopperPath)];
  const timeout = optionalHopperStartupTimeoutCheck(
    providerHost,
    configuration,
  );
  if (timeout !== undefined) checks.push(timeout);
  // Process admission still describes the original terminal invocation.
  checks.push(...runtimeConfigurationChecks(host));
  if (hopperVersionCheck !== undefined) checks.push(hopperVersionCheck);
  if (providerInspections !== undefined)
    checks.push(...providerInspections.flatMap(providerDoctorChecks));
  if (ilspyCheck !== undefined) checks.push(ilspyCheck);
  if (hopperDemoCheck !== undefined) checks.push(hopperDemoCheck);

  const { configuredHopperPath, configuredIlspyCmdPath } = providerHost;
  const settings =
    configuration === undefined
      ? {}
      : {
          ...staticSetting(
            configuration,
            "HOPPER_LAUNCHER_PATH",
            configuredHopperPath,
            hopperPath,
          ),
          ...staticSetting(
            configuration,
            "REA_ILSPY_CMD_PATH",
            configuredIlspyCmdPath,
          ),
        };
  return {
    checks,
    ...(hopperPath === undefined ? {} : { hopperPath }),
    ...(configuredHopperPath === undefined ? {} : { configuredHopperPath }),
    ...(Object.keys(settings).length === 0
      ? {}
      : { staticProviderSettings: settings }),
    ...(providerInspections === undefined ? {} : { providerInspections }),
  };
};

/** Collect diagnostics only for explicitly requested providers without probing others. */
export const collectRequestedProviderDiagnostics = async (
  host: DoctorHost,
  requestedProviders: readonly DoctorProviderId[],
  clients: readonly string[] = [],
): Promise<DoctorDiagnostics> => {
  const requested = new Set<string>(requestedProviders);
  const wantsHopper = requested.has("hopper");
  const wantsExternalProviders = requestedProviders.some(
    (id) => id !== "hopper" && id !== DESKTOP_BUILD_PROVIDER_ID,
  );
  if (!wantsHopper && !wantsExternalProviders) return { checks: [] };

  const selection = await host.forProviderDiagnostics?.(clients);
  const providerHost = selection?.host ?? host;
  const configuration = selection?.configuration;

  const configuredHopperFailure = wantsHopper
    ? staticProviderFailure(configuration, "hopper", "HOPPER_LAUNCHER_PATH")
    : undefined;

  const [hopperOutcome, providerInspections] = await settleConcurrent([
    wantsHopper
      ? (async () => {
          if (configuredHopperFailure !== undefined)
            return { hopperFailure: configuredHopperFailure };
          const location = await findHopper(providerHost, configuration);
          if (!location.ok) return { hopperFailure: location.error };
          const hopperPath = location.value;
          const [hopperVersionCheck, hopperDemoCheck] = await settleConcurrent([
            optionalHopperVersionCheck(providerHost, hopperPath, configuration),
            optionalHopperDemoCheck(providerHost, hopperPath),
          ]);
          return { hopperPath, hopperVersionCheck, hopperDemoCheck };
        })()
      : Promise.resolve(undefined),
    wantsExternalProviders
      ? Promise.resolve(providerHost.providerInspections?.(clients))
      : Promise.resolve(undefined),
  ]);

  const checks: DoctorCheck[] = [];
  let hopperPath: string | undefined;
  if (hopperOutcome !== undefined) {
    hopperPath = hopperOutcome.hopperPath;
    checks.push(
      hopperOutcome.hopperFailure ?? hopperCheck(providerHost, hopperPath),
    );
    const timeout = optionalHopperStartupTimeoutCheck(
      providerHost,
      configuration,
    );
    if (timeout !== undefined) checks.push(timeout);
    if (hopperOutcome.hopperVersionCheck !== undefined)
      checks.push(hopperOutcome.hopperVersionCheck);
    if (hopperOutcome.hopperDemoCheck !== undefined)
      checks.push(hopperOutcome.hopperDemoCheck);
  }

  const filteredInspections = providerInspections?.filter(({ id }) =>
    requested.has(id),
  );
  if (filteredInspections !== undefined)
    checks.push(...filteredInspections.flatMap(providerDoctorChecks));

  return {
    checks,
    ...(hopperPath === undefined ? {} : { hopperPath }),
    ...(wantsHopper && providerHost.configuredHopperPath !== undefined
      ? { configuredHopperPath: providerHost.configuredHopperPath }
      : {}),
    ...(filteredInspections === undefined
      ? {}
      : { providerInspections: filteredInspections }),
    ...(configuration === undefined
      ? {}
      : { providerEnvironment: configuration.environment }),
  };
};

type StaticProviderSettingName = keyof StaticDoctorProviderSettings;

const staticProviderFailure = (
  configuration: DoctorProviderConfiguration | undefined,
  name: string,
  setting: StaticProviderSettingName,
): DoctorCheck | undefined => {
  const failure = configuration?.failure;
  if (failure !== undefined)
    return {
      name,
      ok: false,
      classification: failure.classification,
      detail: failure.detail,
      remediation: failure.remediation,
    };
  return configuration?.unresolved?.has(setting) === true
    ? unresolvedSettingCheck(name, setting)
    : undefined;
};

const firstUnresolvedSetting = (
  configuration: DoctorProviderConfiguration | undefined,
  consulted: (environment: Readonly<NodeJS.ProcessEnv>) => readonly string[],
): string | undefined => {
  if (configuration?.unresolved === undefined) return undefined;
  const { environment, unresolved } = configuration;
  return unresolved.size === 0
    ? undefined
    : consulted(environment).find((name) => unresolved.has(name));
};

const unresolvedSettingCheck = (
  name: string,
  setting: string,
): DoctorCheck => ({
  name,
  ok: false,
  classification: "unknown",
  detail: `The selected client's registration has an unresolved ${setting}.`,
  remediation:
    "Resolve the setting in the selected client's registration, then rerun doctor.",
});

const staticSetting = (
  configuration: DoctorProviderConfiguration,
  name: StaticProviderSettingName,
  configured: string | undefined,
  discovered?: string,
): StaticDoctorProviderSettings => {
  if (configuration.failure !== undefined) return {};
  const value = configured ?? discovered;
  if (value === undefined) return {};
  const source =
    configured === undefined
      ? "auto"
      : configuration.savedDefaults?.has(name)
        ? "config"
        : "env";
  return { [name]: { value, source } };
};

/** Evaluate core health while treating unconfigured providers as optional. */
export const doctorHealthy = (
  checks: readonly DoctorCheck[],
  providers: {
    readonly hopperAvailable: boolean;
    readonly hopperConfigured: boolean;
    readonly providerInspections:
      | readonly DoctorProviderInspection[]
      | undefined;
  },
): boolean => {
  const audited = checks.filter(({ name }) => !isDesktopBuildCheck(name));
  if (providers.providerInspections === undefined)
    return audited.every(({ ok }) => ok);
  const providerChecks = audited.filter(
    ({ name }) =>
      name.startsWith("hopper") ||
      providers.providerInspections?.some((inspection) =>
        providerCheckName(inspection.id, name),
      ) === true,
  );
  const coreHealthy = audited
    .filter((candidate) => !providerChecks.includes(candidate))
    .every(({ ok }) => ok);
  const configuredProvidersHealthy = providerChecks
    .filter(({ name }) => {
      // Validate the supplied setting independently of provider discovery.
      if (name === "hopper-startup-timeout") return true;
      if (name.startsWith("hopper")) return providers.hopperConfigured;
      return providers.providerInspections?.some(
        (inspection) =>
          inspection.configured && providerCheckName(inspection.id, name),
      );
    })
    .every(({ ok }) => ok);
  return (
    coreHealthy &&
    configuredProvidersHealthy &&
    (providers.hopperAvailable ||
      providers.providerInspections.some(({ available }) => available))
  );
};

/** Runtime support follows the shared rule, which judges Bun by its Node.js compatibility. */
export const nodeCheck = ({
  runtime,
}: Pick<DoctorHost, "runtime">): DoctorCheck => {
  const failure = {
    remediation: `Install ${SUPPORTED_NODE_VERSION_PROSE}.`,
    classification: "missing_dependency",
  } as const;
  if (runtime.id === "node")
    return {
      ...check(
        "node",
        supportsJavaScriptRuntime(runtime),
        runtime.version,
        failure,
      ),
      details: { runtime: "node", version: runtime.version },
    };
  return {
    ...check(
      "node",
      supportsJavaScriptRuntime(runtime),
      `Bun ${runtime.version} (Node.js ${runtime.nodeCompatibilityVersion} compatibility)`,
      failure,
    ),
    details: {
      runtime: "bun",
      version: runtime.version,
      node_compatibility_version: runtime.nodeCompatibilityVersion,
    },
  };
};

export const hostCheck = async (host: DoctorHost): Promise<DoctorCheck> => {
  const macosVersion =
    host.platform === "darwin" ? await host.macosVersion() : undefined;
  const linuxDistribution =
    host.platform === "linux" ? await host.linuxDistribution() : undefined;
  const macosMajor = macosMajorVersion(macosVersion);
  if (host.platform === "darwin" && macosMajor === undefined)
    return {
      name: "host",
      ok: false,
      classification: "unknown",
      detail:
        macosVersion === undefined
          ? "The macOS version could not be determined."
          : `The macOS version probe returned an unrecognized value: ${JSON.stringify(macosVersion)}.`,
      remediation: "Check /usr/bin/sw_vers -productVersion and rerun doctor.",
    };
  const supported =
    (host.platform === "darwin" &&
      macosMajor !== undefined &&
      macosMajor >= 12) ||
    (host.platform === "linux" && supportsReaHost(linuxDistribution)) ||
    (host.platform === "win32" && host.architecture === "x64");
  const detail =
    macosVersion ??
    (linuxDistribution === undefined
      ? `${host.platform} ${host.architecture}`
      : `${linuxDistribution.id} ${linuxDistribution.versionId ?? "unknown"}`);
  return check("host", supported, detail, {
    remediation: `REA supports macOS 12+, Linux distributions with a recognized apt, dnf, or pacman package family, and the experimental Windows x64 Ghidra P0 boundary; automated Hopper setup on Linux additionally requires ${LINUX_HOPPER_SETUP_HOSTS}.`,
    classification: "unsupported_host",
  });
};

const findHopper = async (
  host: DoctorProviderProbeHost,
  configuration: DoctorProviderConfiguration | undefined,
): Promise<Result<string | undefined, DoctorCheck>> => {
  if (host.configuredHopperPath !== undefined)
    return ok(await firstExecutable(host, [host.configuredHopperPath]));
  const unresolvedHome = firstUnresolvedSetting(configuration, (environment) =>
    selectedHomeDirectorySettings(host.platform, environment),
  );
  const discovery = hopperLauncherDiscovery(
    host.platform,
    unresolvedHome === undefined ? host.homeDirectory : undefined,
  );
  const fixed = await firstExecutable(host, discovery.candidates);
  if (fixed !== undefined) return ok(fixed);
  if (unresolvedHome !== undefined && discovery.stopsAtUnresolvedHome)
    return err(unresolvedSettingCheck("hopper", unresolvedHome));
  if (!discovery.probesMacApplicationBundles) return ok(undefined);
  const renamed = await firstExecutable(host, await host.manualHopperPaths());
  if (renamed !== undefined) return ok(renamed);
  const brewCandidate = await host.brewHopperPath();
  return ok(
    await firstExecutable(
      host,
      brewCandidate === undefined ? [] : [brewCandidate],
    ),
  );
};

const firstExecutable = async (
  host: DoctorProviderProbeHost,
  candidates: readonly string[],
): Promise<string | undefined> => {
  for (const candidate of new Set(candidates))
    if (await host.executable(candidate)) return candidate;
  return undefined;
};

/**
 * The Hopper provider refuses this host whatever launcher is configured, so
 * doctor names the providers that can run here instead of Hopper setup.
 */
const unsupportedHopperHostCheck = (
  host: DoctorProviderProbeHost,
): DoctorCheck => {
  const advice = unsupportedHopperHostAdvice(host.platform);
  return check("hopper", false, host.configuredHopperPath ?? host.platform, {
    remediation: `${advice.reason} ${host.configuredHopperPath === undefined ? "" : "Remove HOPPER_LAUNCHER_PATH. "}${advice.alternative}, then run rea doctor again.`,
    classification: "unsupported_host",
  });
};

const hopperCheck = (
  host: DoctorProviderProbeHost,
  hopperPath: string | undefined,
): DoctorCheck =>
  check(
    "hopper",
    hopperPath !== undefined,
    hopperPath ?? host.configuredHopperPath,
    {
      remediation:
        host.configuredHopperPath === undefined
          ? "Run rea setup to install Hopper, or set HOPPER_LAUNCHER_PATH."
          : "Unset or update HOPPER_LAUNCHER_PATH to an executable Hopper launcher.",
      classification:
        host.configuredHopperPath === undefined
          ? "missing_analysis_engine"
          : "config_drift",
    },
  );

const optionalHopperStartupTimeoutCheck = (
  host: DoctorProviderProbeHost,
  configuration: DoctorProviderConfiguration | undefined,
): DoctorCheck | undefined => {
  if (configuration?.unresolved?.has("REA_HOPPER_STARTUP_TIMEOUT_MS") === true)
    return unresolvedSettingCheck(
      "hopper-startup-timeout",
      "REA_HOPPER_STARTUP_TIMEOUT_MS",
    );
  const parsed = host.nativeConfiguration?.configuredHopperStartupTimeout;
  if (parsed === undefined) return undefined;
  return check(
    "hopper-startup-timeout",
    parsed.ok,
    parsed.ok
      ? `REA_HOPPER_STARTUP_TIMEOUT_MS=${String(parsed.value)}`
      : `REA_HOPPER_STARTUP_TIMEOUT_MS: ${parsed.error.settings.map(({ constraint }) => constraint).join("; ")}`,
    {
      classification: "config_drift",
      remediation: `Unset REA_HOPPER_STARTUP_TIMEOUT_MS to use the default, or set it to a positive decimal integer from 1 to ${String(MAX_NODE_TIMER_DELAY_MS)} milliseconds.`,
    },
  );
};

/**
 * Project every native-analysis admission failure except the Hopper timeout,
 * which already has its own check. Provider scopes include engine settings.
 * Settings that block process start are marked for every doctor scope.
 */
export const runtimeConfigurationChecks = (
  host: DoctorHost,
): readonly DoctorCheck[] => {
  const issues = host.nativeConfiguration?.issues;
  if (issues === undefined || issues.length === 0) return [];
  const grouped: { setting: string; constraints: string[] }[] = [];
  for (const issue of issues) {
    if (issue.setting === "REA_HOPPER_STARTUP_TIMEOUT_MS") continue;
    const existing = grouped.find((item) => item.setting === issue.setting);
    if (existing === undefined)
      grouped.push({ setting: issue.setting, constraints: [issue.constraint] });
    else existing.constraints.push(issue.constraint);
  }
  return grouped.map(({ setting, constraints }) => ({
    ...check(
      `runtime-configuration:${setting}`,
      false,
      constraints
        .map((constraint) =>
          constraint.includes(setting)
            ? constraint.replace(/\.$/u, "")
            : `${setting}: ${constraint}`,
        )
        .join("; "),
      {
        classification: "config_drift",
        remediation: `Correct ${setting} in the environment that starts REA (your shell or the MCP client's registration), then rerun.`,
      },
    ),
    details: { setting },
  }));
};

const optionalHopperVersionCheck = async (
  host: DoctorProviderProbeHost,
  hopperPath: string | undefined,
  configuration: DoctorProviderConfiguration | undefined,
): Promise<DoctorCheck | undefined> => {
  if (host.platform !== "linux" || hopperPath === undefined) return undefined;
  const cacheSetting = firstUnresolvedSetting(
    configuration,
    linuxHopperReleaseCacheLocationSettings,
  );
  if (cacheSetting !== undefined)
    return unresolvedSettingCheck("hopper-version", cacheSetting);
  const inspected = await host.inspectLinuxHopper(hopperPath);
  const buildCheck = check("hopper-version", inspected.ok, hopperPath, {
    remediation: inspected.ok
      ? ""
      : hopperVerificationRemediation(
          inspected.error,
          host.configuredHopperPath === hopperPath,
        ),
    classification:
      !inspected.ok &&
      [
        "release_metadata",
        "download",
        "verification_unavailable",
        "cancelled",
        "cleanup_failed",
      ].includes(inspected.error.reason)
        ? "unknown"
        : "config_drift",
  });
  return {
    ...buildCheck,
    details: inspected.ok
      ? {
          reported_release_version: inspected.value.version,
          launcher_sha256: inspected.value.sha256,
          primary_fingerprint: inspected.value.primaryFingerprint,
          source: inspected.value.source,
        }
      : { reason: inspected.error.reason, message: inspected.error.message },
  };
};

const optionalHopperDemoCheck = async (
  host: DoctorProviderProbeHost,
  hopperPath: string | undefined,
): Promise<DoctorCheck | undefined> =>
  host.platform !== "linux" || hopperPath === undefined
    ? undefined
    : host.linuxDemoRuntimeCheck();

const optionalIlspyCheck = async (
  host: DoctorProviderProbeHost,
): Promise<DoctorCheck | undefined> => {
  if (host.configuredIlspyCmdPath === undefined) return undefined;
  const version = await host.ilspyCmdVersion?.(host.configuredIlspyCmdPath);
  return check(
    "ilspycmd",
    version !== undefined,
    version === undefined
      ? host.configuredIlspyCmdPath
      : `${host.configuredIlspyCmdPath} (${version})`,
    {
      remediation:
        "Unset REA_ILSPY_CMD_PATH or point it at a runnable ilspycmd executable.",
      classification: "config_drift",
    },
  );
};

const optionalTargetCheck = async (
  target: string | undefined,
  host: DoctorHost,
): Promise<DoctorCheck | undefined> =>
  target === undefined ? undefined : host.inspectTarget(target);

const check = (
  name: string,
  ok: boolean,
  detail: string | undefined,
  failure: {
    readonly remediation: string;
    readonly classification: Exclude<DoctorCheck["classification"], "healthy">;
  },
): DoctorCheck => ({
  name,
  ok,
  classification: ok ? "healthy" : failure.classification,
  ...(detail === undefined ? {} : { detail }),
  ...(ok ? {} : { remediation: failure.remediation }),
});

const providerDoctorChecks = (
  inspection: DoctorProviderInspection,
): readonly DoctorCheck[] =>
  inspection.checks.map((candidate) => ({
    name:
      candidate.name === "configuration"
        ? inspection.id
        : `${inspection.id}-${candidate.name}`,
    ok: candidate.ok,
    classification: candidate.classification,
    detail: candidate.detail,
    ...(candidate.remediation === null
      ? {}
      : { remediation: candidate.remediation }),
    ...(candidate.details === undefined ? {} : { details: candidate.details }),
  }));

const unsupportedHopperRemediation = (configured: boolean): string =>
  configured
    ? "The configured HOPPER_LAUNCHER_PATH binary does not match the current official Linux demo or any retained authenticated package. Unset or update HOPPER_LAUNCHER_PATH in the environment that starts REA, then run rea setup --yes --install-hopper to install and retain the current authenticated build."
    : "Run rea setup --yes --install-hopper to install and retain an authenticated official Hopper package for offline use.";

const hopperVerificationRemediation = (
  error: HopperReleaseError,
  configured: boolean,
): string =>
  error.reason === "unsupported_hopper_build"
    ? unsupportedHopperRemediation(configured)
    : `Hopper publisher verification could not complete: ${error.message} Resolve the reported verification failure, then rerun rea doctor.`;

const providerCheckName = (providerId: string, name: string): boolean =>
  name === providerId || name.startsWith(`${providerId}-`);
