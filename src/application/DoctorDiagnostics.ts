import { windowsNativeHostSupported } from "../domain/windowsNativeArtifactHost.js";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import { supportsJavaScriptRuntime } from "../domain/runtimeSupport.js";
import {
  reportedRuntimeVersion,
  SUPPORTED_NODE_VERSION_PROSE,
} from "../domain/runtimeVersion.js";
import {
  hopperHostSupported,
  hopperLauncherDiscovery,
  unsupportedHopperHostAdvice,
} from "../hopperPaths/HopperLauncherDiscovery.js";
import { selectedHomeDirectorySettings } from "../config/homeDirectory.js";
import { ok, err, type Result } from "../domain/result.js";
import { macosMajorVersion } from "../domain/macosVersion.js";
import { toolSetupRemediation } from "../domain/toolSetupRemediation.js";
import type { HopperReleaseError } from "./HopperReleaseFeed.js";
import {
  hopperSetupSupport,
  LINUX_HOPPER_SETUP_HOSTS,
  supportsReaHost,
} from "./LinuxHopper.js";
import { linuxHopperReleaseCacheLocationSettings } from "./LinuxHopperCacheDirectory.js";
import type {
  DoctorHost,
  DoctorProviderConfiguration,
  DoctorProviderProbeHost,
  StaticDoctorProviderSettings,
} from "./Doctor.js";
import {
  MAC_HOPPER_PYTHON_SETTINGS,
  type DoctorCheck,
  type DoctorProviderInspection,
} from "../ports/DoctorProviderInspection.js";
import type { HopperSetupSupport } from "./LinuxHopper.js";
import { settleConcurrent } from "./settleConcurrent.js";

export interface DoctorDiagnostics {
  readonly nativeConfiguration?: DoctorProviderProbeHost["nativeConfiguration"];
  readonly checks: readonly DoctorCheck[];
  readonly hopperPath?: string;
  readonly configuredHopperPath?: string;
  readonly staticProviderSettings?: StaticDoctorProviderSettings;
  readonly providerInspections?: readonly DoctorProviderInspection[];
}

export const collectDoctorDiagnostics = async (
  target: string | undefined,
  host: DoctorHost,
  clients: readonly string[] = [],
): Promise<DoctorDiagnostics> => {
  const checks: DoctorCheck[] = [nodeCheck(host)];
  const observation = observeHost(host);
  const [machine, providers, targetCheck] = await settleConcurrent([
    observation,
    collectProviderDiagnostics(host, clients, observation),
    optionalTargetCheck(target, host),
  ]);
  checks.push(machine.check, ...providers.checks);
  if (targetCheck !== undefined) checks.push(targetCheck);
  return { ...providers, checks };
};

export const collectSelectedProviderDiagnostics = async (
  host: DoctorHost,
  clients: readonly string[],
  providers: readonly string[],
) => {
  const selection = await host.forProviderDiagnostics?.(clients);
  const providerHost = selection?.host ?? host;
  const selected = providers.filter((id) => id !== "hopper");
  const inspections =
    selected.length === 0
      ? []
      : ((await providerHost.providerInspections?.(clients, selected)) ?? []);
  const unavailableProviders =
    providerHost.nativeConfiguration?.unavailableProviders;
  if (!providers.includes("hopper"))
    return { inspections, unavailableProviders };
  const hostObservation = await observeHost(host);
  const { checks, hopperPath, hopperVersionCheck, hopperDemoCheck } =
    await collectHopperDiagnostics(
      providerHost,
      selection?.configuration,
      hostObservation,
    );
  if (hopperVersionCheck !== undefined) checks.push(hopperVersionCheck);
  if (hopperDemoCheck !== undefined) checks.push(hopperDemoCheck);
  const version = hopperVersionCheck?.details?.reported_release_version;
  return {
    inspections,
    unavailableProviders,
    hopper: {
      checks,
      hostCheck: hostObservation.check,
      found: hopperPath !== undefined,
      providerVersion: typeof version === "string" ? version : null,
    },
  };
};

const probeHopper = async (
  providerHost: DoctorProviderProbeHost,
  configuration: DoctorProviderConfiguration | undefined,
) => {
  const configuredHopperFailure = staticProviderFailure(
    configuration,
    "hopper",
    "HOPPER_LAUNCHER_PATH",
  );

  if (configuredHopperFailure !== undefined)
    return { hopperFailure: configuredHopperFailure };
  if (!hopperHostSupported(providerHost.platform))
    return { hopperFailure: unsupportedHopperHostCheck(providerHost) };
  const location = await findHopper(providerHost, configuration);
  if (!location.ok) return { hopperFailure: location.error };
  const hopperPath = location.value;
  const hopperLinkerCheck =
    providerHost.platform === "linux" && hopperPath !== undefined
      ? await providerHost.linuxHopperLinkerCheck?.(hopperPath)
      : undefined;
  if (hopperLinkerCheck?.ok === false) return { hopperPath, hopperLinkerCheck };
  const [hopperVersionCheck, hopperDemoCheck] = await settleConcurrent([
    optionalHopperVersionCheck(providerHost, hopperPath, configuration),
    optionalHopperDemoCheck(providerHost, hopperPath, configuration),
  ]);
  return {
    hopperPath,
    hopperLinkerCheck,
    hopperVersionCheck,
    hopperDemoCheck,
  };
};

const collectHopperDiagnostics = async (
  providerHost: DoctorProviderProbeHost,
  configuration: DoctorProviderConfiguration | undefined,
  observation: HostObservation | Promise<HostObservation>,
) => {
  const hopperOutcome = await probeHopper(providerHost, configuration);
  const {
    hopperPath,
    hopperLinkerCheck,
    hopperVersionCheck,
    hopperDemoCheck,
    hopperFailure,
  } = hopperOutcome;
  const checks = [
    hopperFailure ??
      hopperCheck(providerHost, hopperPath, (await observation).hopper),
  ];
  if (hopperLinkerCheck !== undefined) checks.push(hopperLinkerCheck);
  const timeout = optionalHopperStartupTimeoutCheck(
    providerHost,
    configuration,
  );
  if (timeout !== undefined) checks.push(timeout);

  return { checks, hopperPath, hopperVersionCheck, hopperDemoCheck };
};

const collectProviderDiagnostics = async (
  host: DoctorHost,
  clients: readonly string[],
  observation: Promise<HostObservation>,
): Promise<DoctorDiagnostics> => {
  const selection = await host.forProviderDiagnostics?.(clients);
  const providerHost = selection?.host ?? host;
  const configuration = selection?.configuration;
  const ilspyFailure = staticProviderFailure(
    configuration,
    "ilspycmd",
    "REA_ILSPY_CMD_PATH",
  );

  const [hopper, providerInspections, ilspyCheck] = await settleConcurrent([
    collectHopperDiagnostics(providerHost, configuration, observation),
    Promise.resolve(providerHost.providerInspections?.(clients)),
    ilspyFailure === undefined
      ? optionalIlspyCheck(providerHost)
      : Promise.resolve(ilspyFailure),
  ]);
  const { checks, hopperPath, hopperVersionCheck, hopperDemoCheck } = hopper;
  checks.push(...runtimeConfigurationChecks(providerHost));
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
          ...staticSetting(
            configuration,
            "REA_WABT_BIN_DIRECTORY",
            configuration.environment.REA_WABT_BIN_DIRECTORY,
          ),
        };
  return {
    checks,
    nativeConfiguration: providerHost.nativeConfiguration,
    ...(hopperPath === undefined ? {} : { hopperPath }),
    ...(configuredHopperPath === undefined ? {} : { configuredHopperPath }),
    ...(Object.keys(settings).length === 0
      ? {}
      : { staticProviderSettings: settings }),
    ...(providerInspections === undefined ? {} : { providerInspections }),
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
  if (
    configuration.failure !== undefined ||
    configuration.unresolved?.has(name) === true
  )
    return {};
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

export const nodeCheck = ({
  runtime,
}: Pick<DoctorHost, "runtime">): DoctorCheck => {
  const failure = {
    remediation: `Install ${SUPPORTED_NODE_VERSION_PROSE}.`,
    classification: "missing_dependency",
  } as const;
  const result = check(
    "node",
    supportsJavaScriptRuntime(runtime),
    runtime.id === "node"
      ? runtime.version
      : `Bun ${runtime.version} (Node.js ${runtime.nodeCompatibilityVersion} compatibility)`,
    failure,
  );
  const { id, ...details } = reportedRuntimeVersion(runtime);
  return { ...result, details: { runtime: id, ...details } };
};

interface HostObservation {
  readonly check: DoctorCheck;
  readonly hopper: HopperSetupSupport;
}

const observeHost = async (host: DoctorHost): Promise<HostObservation> => {
  const macosVersion =
    host.platform === "darwin" ? await host.macosVersion() : undefined;
  const linuxDistribution =
    host.platform === "linux" || host.platform === "android"
      ? await host.linuxDistribution()
      : undefined;
  const hopper = hopperSetupSupport(host, macosVersion, linuxDistribution);
  const macosMajor = macosMajorVersion(macosVersion);
  if (host.platform === "darwin" && macosMajor === undefined)
    return {
      hopper,
      check: {
        name: "host",
        ok: false,
        classification: "unknown",
        detail:
          macosVersion === undefined
            ? "The macOS version could not be determined."
            : `The macOS version probe returned an unrecognized value: ${JSON.stringify(macosVersion)}.`,
        remediation: "Check /usr/bin/sw_vers -productVersion and rerun doctor.",
      },
    };
  const supported =
    (host.platform === "darwin" &&
      macosMajor !== undefined &&
      macosMajor >= 12) ||
    ((host.platform === "linux" ||
      (host.platform === "android" && linuxDistribution?.id === "termux")) &&
      supportsReaHost(linuxDistribution)) ||
    windowsNativeHostSupported(host);
  const detail =
    macosVersion ??
    (linuxDistribution === undefined
      ? `${host.platform} ${host.architecture}`
      : `${linuxDistribution.id} ${linuxDistribution.versionId ?? "unknown"}`);
  return {
    hopper,
    check: check("host", supported, detail, {
      remediation: `REA supports macOS 12+, NixOS, Linux distributions with a recognized apt, dnf, or pacman package family, and the experimental Windows x64 Ghidra P0 boundary; automated Hopper setup on Linux additionally requires ${LINUX_HOPPER_SETUP_HOSTS}.`,
      classification: "unsupported_host",
    }),
  };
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

const unsupportedHopperHostCheck = (
  host: DoctorProviderProbeHost,
): DoctorCheck => {
  const advice = unsupportedHopperHostAdvice(host);
  return check("hopper", false, host.configuredHopperPath ?? host.platform, {
    remediation: `${advice.reason} ${host.configuredHopperPath === undefined ? "" : "Remove HOPPER_LAUNCHER_PATH. "}${advice.alternative}, then run rea doctor again.`,
    classification: "unsupported_host",
  });
};

const hopperCheck = (
  host: DoctorProviderProbeHost,
  hopperPath: string | undefined,
  support: HopperSetupSupport,
): DoctorCheck =>
  check(
    "hopper",
    hopperPath !== undefined,
    hopperPath ?? host.configuredHopperPath,
    {
      remediation: hopperRemediation(host, support),
      classification:
        host.configuredHopperPath === undefined
          ? "missing_analysis_engine"
          : "config_drift",
    },
  );

const hopperRemediation = (
  host: DoctorProviderProbeHost,
  support: HopperSetupSupport,
): string => {
  if (host.configuredHopperPath !== undefined)
    return "Unset or update HOPPER_LAUNCHER_PATH to an executable Hopper launcher.";
  if (support.supported === false) return support.remediation;
  return toolSetupRemediation(
    "hopper",
    "Run rea setup to install Hopper, or set HOPPER_LAUNCHER_PATH.",
  );
};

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

const runtimeConfigurationChecks = (
  host: DoctorProviderProbeHost,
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
  configuration: DoctorProviderConfiguration | undefined,
): Promise<DoctorCheck | undefined> => {
  if (hopperPath === undefined) return undefined;
  if (host.platform === "linux") return host.linuxDemoRuntimeCheck();
  if (host.platform !== "darwin" || host.macHopperPythonCheck === undefined)
    return undefined;
  const unresolved = firstUnresolvedSetting(
    configuration,
    () => MAC_HOPPER_PYTHON_SETTINGS,
  );
  return unresolved === undefined
    ? host.macHopperPythonCheck(hopperPath)
    : unresolvedSettingCheck("hopper-python", unresolved);
};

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
