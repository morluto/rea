import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  cancelledBy,
  carriedReason,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import {
  bindArtifactFileCleanup,
  ArtifactReaderFailure,
  AnalysisCleanupLease,
  ArtifactResourceScope,
} from "../resources/index.js";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { posix, win32 } from "node:path";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import type {
  DoctorCheck,
  DoctorProviderInspection,
  DoctorProviderSetting,
} from "../ports/DoctorProviderInspection.js";
import {
  inspectNativeAnalysisConfiguration,
  type NativeAnalysisConfigurationInspection,
} from "../config/parseConfig.js";
import { homeDirectoryFromEnvironment } from "../config/homeDirectory.js";
import {
  omitEnvironmentSettings,
  snapshotEnvironment,
} from "../process/snapshotEnvironment.js";
import { appendCallerPath } from "../filesystem/callerPath.js";

import { analysisErrorRemediationAction } from "../domain/analysisErrorPresentation.js";
import { BinaryTargetError } from "../domain/configurationErrors.js";
import {
  execFileOutput,
  ExecFileOutputCancelledError,
  execFileOutputFailure,
  execFileFailureCapturedOutput,
} from "../process/ExecFileOutput.js";
import { jsonValueSchema } from "../domain/jsonValue.js";
import {
  javaScriptRuntime,
  type JavaScriptRuntime,
} from "../domain/runtimeVersion.js";
import { installedCaskAppdir, probeHomebrew } from "./homebrew.js";
import { readMacHopperRenamedLauncherCandidates } from "../hopperPaths/MacHopperPaths.js";
import {
  inspectLinuxHopperLauncher,
  linuxSharedLibrariesAvailable,
  readLinuxDistribution,
  type LinuxDistribution,
} from "./LinuxHopper.js";
import type { Result } from "../domain/result.js";
import type { HopperReleaseError } from "./HopperReleaseFeed.js";
import type { VerifiedLinuxHopperLauncher } from "./LinuxHopperPublisher.js";
import {
  readInstalledSkillIdentity,
  type InstalledSkillIdentity,
  type SkillPathIssue,
} from "./SetupSkill.js";
import type { CatalogIdentitySnapshot } from "../contracts/catalog/recordedCatalogDigests.js";
import { loadDefaultCatalogIdentity } from "../contracts/catalog/defaultCatalogIdentity.js";
import { PRODUCT_IDENTITY, SDK_IDENTITY } from "../identity.js";
import {
  readClientRegistrationStatuses,
  type ClientRegistrationSelection,
  type ClientRegistrationStatus,
} from "./ClientRegistrationStatus.js";
import type { ProviderRequestBudgetResolver } from "./ClientRegistrationEnvironment.js";
import { invokingPackageRunner } from "./ClientRegistrationIdentity.js";
import {
  copyableProviderRegistrationSettings,
  registrationSpelledSettings,
} from "./SetupRegistrationEnvironment.js";
import {
  collectDoctorDiagnostics,
  type DoctorDiagnostics,
} from "./DoctorDiagnostics.js";
import {
  clientRegistrationCheck,
  configuredDoctorScope,
  doctorHealthy,
  doctorProviderSummary,
  type DoctorProviderSummary,
  normalizeDoctorScope,
  scopeDoctorChecks,
  selectConfiguredDoctorScope,
  type DoctorConfiguredScopeReport,
  type DoctorProviderState,
  type DoctorScopeReport,
} from "./DoctorScope.js";
import { selectedDesktopBuildChecks } from "./DesktopBuildDoctor.js";
import { tccDisclaimingClientDisplayName } from "./SupportedClients.js";
import type {
  DesktopBuildFacts,
  DesktopBuildFactsInput,
  OwnedProviderSetting,
} from "../ports/DesktopBuildHost.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { settleConcurrent } from "./settleConcurrent.js";
import {
  bunxCachePackageReference,
  hexDigits,
  npxCache,
  packageRunnerSegments,
  segmentAt,
} from "./PackageRunnerCachePath.js";

export interface DoctorProviderConfiguration {
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly savedDefaults?: ReadonlySet<string> | undefined;
  readonly unresolved?: ReadonlySet<string>;
  readonly failure?: {
    readonly detail: string;
    readonly remediation: string;
    readonly code: string;
    readonly classification: "unknown" | "config_drift";
  };
}

export interface DoctorHost {
  readonly signal?: AbortSignal;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly runtime: JavaScriptRuntime;
  readonly homeDirectory: string;
  readonly configuredHopperPath?: string;
  readonly nativeConfiguration?: NativeAnalysisConfigurationInspection;
  readonly configuredIlspyCmdPath?: string;
  readonly packageRunner?: NonNullable<
    ReturnType<typeof invokingPackageRunner>
  >;
  macosVersion(): Promise<string | undefined>;
  linuxDistribution(): Promise<LinuxDistribution | undefined>;
  inspectTarget(path: string): Promise<DoctorCheck>;
  /** Filesystem presence only; linker readiness must not select another launcher. */
  executable(path: string): Promise<boolean>;
  linuxHopperLinkerCheck?(path: string): Promise<DoctorCheck>;
  inspectLinuxHopper(
    path: string,
  ): Promise<Result<VerifiedLinuxHopperLauncher, HopperReleaseError>>;
  linuxDemoRuntimeCheck(): Promise<DoctorCheck>;
  macHopperPythonCheck?(launcherPath: string): Promise<DoctorCheck>;
  brewHopperPath(): Promise<string | undefined>;
  manualHopperPaths(): Promise<readonly string[]>;
  providerInspections?(
    clients: readonly string[],
    providers?: readonly string[],
  ): Promise<readonly DoctorProviderInspection[]>;
  forProviderDiagnostics?(clients: readonly string[]): Promise<{
    readonly host: DoctorProviderProbeHost;
    readonly configuration: DoctorProviderConfiguration;
  }>;
  resolveProviderRequestBudget?: ProviderRequestBudgetResolver;
  installationLaunchers?(): Promise<readonly DoctorInstallationLauncher[]>;
  installedSkillIdentity?(
    clientIds: readonly string[] | undefined,
  ): Promise<InstalledSkillIdentity | undefined>;
  close?(): Promise<string | undefined>;
  clientRegistrations?(
    selectedClientIds?: ClientRegistrationSelection,
    providerSettings?: Readonly<Record<string, string>>,
    ownedProviderSetting?: OwnedProviderSetting,
    observeProbeSetting?: (client: string, name: string, value: string) => void,
  ): Promise<readonly ClientRegistrationStatus[]>;
  ilspyCmdVersion?(path: string): Promise<string | undefined>;
  desktopBuildFacts?(
    clientIds: readonly string[] | undefined,
  ): Promise<DesktopBuildFacts>;
}

export type DoctorProviderProbeHost = Pick<
  DoctorHost,
  | "platform"
  | "architecture"
  | "homeDirectory"
  | "configuredHopperPath"
  | "nativeConfiguration"
  | "configuredIlspyCmdPath"
  | "executable"
  | "linuxHopperLinkerCheck"
  | "inspectLinuxHopper"
  | "linuxDemoRuntimeCheck"
  | "macHopperPythonCheck"
  | "brewHopperPath"
  | "manualHopperPaths"
  | "providerInspections"
  | "ilspyCmdVersion"
>;

export type StaticDoctorProviderSettings = Readonly<
  Partial<
    Record<
      "HOPPER_LAUNCHER_PATH" | "REA_ILSPY_CMD_PATH" | "REA_WABT_BIN_DIRECTORY",
      DoctorProviderSetting
    >
  >
>;

export interface DoctorReport extends DoctorProviderSummary {
  readonly healthy: boolean;
  readonly environment_healthy: boolean;
  readonly scope: DoctorScopeReport;
  readonly scope_checks?: readonly DoctorCheck[];
  readonly informational_checks: readonly DoctorCheck[];
  readonly configured_scope?: DoctorConfiguredScopeReport;
  readonly hopperPath?: string;
  readonly staticProviderSettings?: StaticDoctorProviderSettings;
  readonly providerInspections?: readonly DoctorProviderInspection[];
  readonly checks: readonly DoctorCheck[];
  readonly identity?: DoctorIdentity;
}

export interface DoctorScope {
  readonly clients?: readonly string[];
  readonly skillClients?: readonly string[];
  readonly providers?: readonly string[];
  readonly skill?: boolean;
}

export type DoctorSkillState =
  | "aligned"
  | "stale"
  | "missing"
  | "unmanaged"
  | "unknown";

interface DoctorIdentity {
  readonly cli_package_version: string;
  readonly expected_skill_version: string;
  readonly sdk: typeof SDK_IDENTITY;
  readonly catalog: CatalogIdentitySnapshot;
  readonly live_server: {
    readonly state: "unknown";
    readonly remediation: string;
  };
  readonly installations: {
    readonly paths: readonly string[];
    readonly state: "single" | "multiple" | "unknown";
  };
  readonly skill: {
    readonly installed_version: string | null;
    readonly installed_tool_count: number | null;
    readonly state: DoctorSkillState;
    readonly issues?: readonly SkillPathIssue[];
    readonly remediation: string | null;
  };
  readonly registrations: readonly ClientRegistrationStatus[];
}

export const runDoctor = async (
  target?: string,
  selectedHost?: DoctorHost,
  requestedScope?: DoctorScope,
): Promise<DoctorReport> =>
  selectedHost === undefined
    ? runDoctorOwned(target, systemDoctorHost(), requestedScope)
    : inspectDoctor(target, selectedHost, requestedScope);

export const runDoctorOwned = async (
  target: string | undefined,
  host: DoctorHost,
  requestedScope?: DoctorScope,
): Promise<DoctorReport> => {
  const { report, cleanup } = await withOwnedDoctorHost(host, () =>
    inspectDoctor(target, host, requestedScope),
  );
  if (cleanup === undefined && report.healthy && host.signal?.aborted)
    throw cancelledBy("doctor", host.signal, {
      diagnostics: { doctor_report: jsonValueSchema.parse(report) },
    });
  return cleanup === undefined
    ? report
    : doctorReportWithCleanup(report, cleanup);
};

export const doctorCleanupError = (
  cleanup: string | AnalysisError,
): AnalysisError => {
  if (typeof cleanup !== "string") return cleanup;
  const failure = new ProviderCleanupError(
    "rea",
    [],
    { reason: cleanup },
    { operation: "doctor" },
  );
  failure.message = cleanup;
  return failure;
};

export const withOwnedDoctorHost = async <T>(
  host: DoctorHost,
  collect: () => Promise<T>,
) => {
  let report: T;
  try {
    report = await collect();
  } catch (cause: unknown) {
    const cleanup = await closeDoctorHost(host);
    if (cleanup === undefined) throw cause;
    const cleanupError = doctorCleanupError(cleanup);
    if (cause instanceof AnalysisError)
      throw analysisErrorWithCleanupDependencies(cause, cleanupError, "doctor");
    throw new AggregateError(
      [cause, cleanupError],
      "Doctor failed and its resource cleanup remains incomplete.",
      { cause },
    );
  }
  return { report, cleanup: await closeDoctorHost(host) };
};

const inspectDoctor = async (
  target: string | undefined,
  host: DoctorHost,
  requestedScope?: DoctorScope,
): Promise<DoctorReport> => {
  if (host.signal?.aborted) throw cancelledBy("doctor", host.signal);
  const scope = normalizeDoctorScope(requestedScope, target);
  const facts = await collectDoctorFacts(target, host, scope);
  const { checks, providers, identity } = facts;
  const environmentHealthy = doctorHealthy(checks, providers);
  const scoped = scopeDoctorChecks({
    checks,
    registrations: identity.registrations,
    skillState: identity.skill.state,
    providers,
    scope,
  });
  const configured =
    scope.mode === "audit-wide"
      ? await inspectConfiguredScope(target, host, facts)
      : undefined;
  return {
    healthy: scope.mode === "audit-wide" ? environmentHealthy : scoped.healthy,
    environment_healthy: environmentHealthy,
    ...providers.summary,
    scope,
    ...(scope.mode === "audit-wide"
      ? {}
      : { scope_checks: scoped.scopeChecks }),
    informational_checks:
      scope.mode === "audit-wide" ? [] : scoped.informationalChecks,
    ...(configured === undefined ? {} : { configured_scope: configured }),
    ...(facts.hopperPath === undefined ? {} : { hopperPath: facts.hopperPath }),
    ...(facts.staticProviderSettings === undefined
      ? {}
      : { staticProviderSettings: facts.staticProviderSettings }),
    ...(providers.providerInspections === undefined
      ? {}
      : { providerInspections: providers.providerInspections }),
    checks,
    identity,
  };
};

interface DoctorFacts {
  readonly checks: readonly DoctorCheck[];
  readonly identity: DoctorIdentity;
  readonly skillIdentity: InstalledSkillIdentity | undefined;
  readonly providers: DoctorProviderState;
  readonly hopperPath?: string;
  readonly staticProviderSettings?: StaticDoctorProviderSettings;
}

const collectDoctorFacts = async (
  target: string | undefined,
  host: DoctorHost,
  scope: DoctorScopeReport,
): Promise<DoctorFacts> => {
  const diagnostics = await collectDoctorDiagnostics(
    target,
    host,
    scope.clients,
  );
  const {
    checks: diagnosticChecks,
    hopperPath,
    configuredHopperPath,
    staticProviderSettings,
    providerInspections,
  } = diagnostics;
  const providers = doctorProviderState(diagnostics);
  const { hopperAvailable } = providers;
  const selections = providerSettingSelections(
    providerInspections,
    hopperAvailable &&
      hopperPath === configuredHopperPath &&
      staticProviderSettings?.HOPPER_LAUNCHER_PATH?.source !== "config"
      ? hopperPath
      : undefined,
  );
  const identity = await collectDoctorIdentity(host, scope, selections);
  return {
    checks: [
      ...diagnosticChecks,
      ...identity.checks,
      ...registrationAdvisoryChecks(identity.value.registrations),
      ...registrationAppleEventsChecks(
        identity.value.registrations,
        host.platform,
        providers.hopperConfigured || providers.hopperDiscovered === true,
      ),
      ...registrationEnvironmentChecks(
        identity.value.registrations,
        selections,
      ),
      ...(await selectedDesktopBuildChecks(
        host,
        {
          providers: scope.providers,
          clients: scope.clients.length === 0 ? undefined : scope.clients,
        },
        identity.value.skill,
      )),
    ],
    identity: identity.value,
    skillIdentity: identity.skillIdentity,
    providers,
    ...(hopperPath === undefined ? {} : { hopperPath }),
    ...(staticProviderSettings === undefined ? {} : { staticProviderSettings }),
  };
};

const doctorProviderState = (
  diagnostics: DoctorDiagnostics,
): DoctorProviderState => {
  const summary = doctorProviderSummary(diagnostics);
  return {
    summary,
    hopperAvailable: summary.availableProviders.includes("hopper"),
    hopperConfigured: diagnostics.configuredHopperPath !== undefined,
    hopperDiscovered: diagnostics.hopperPath !== undefined,
    providerInspections: diagnostics.providerInspections,
  };
};

const inspectConfiguredScope = async (
  target: string | undefined,
  host: DoctorHost,
  audit: DoctorFacts,
): Promise<DoctorConfiguredScopeReport | undefined> => {
  const clients = configuredDoctorClients(audit.identity.registrations);
  const toolCount = audit.identity.catalog.counts.mcp_tools;
  const selected =
    clients.length === 0
      ? audit
      : await collectClientFacts(host, clients, audit.checks, toolCount);
  const selection = selectConfiguredDoctorScope(clients, selected.providers);
  if (selection === undefined) return undefined;
  return configuredDoctorScope({
    checks: selected.checks,
    registrations: audit.identity.registrations,
    skillState: skillIdentityState(selected.skillIdentity, toolCount),
    providers: selected.providers,
    selection,
    target: target ?? null,
    skillInstalled: skillCopiesPresent(selected.skillIdentity),
    platform: host.platform,
    launcher:
      host.packageRunner === undefined
        ? ["rea"]
        : host.packageRunner === "npx"
          ? ["npx", "-y", PRODUCT_IDENTITY.registrationPackageSpecifier]
          : ["bunx", PRODUCT_IDENTITY.registrationPackageSpecifier],
  });
};

const collectClientFacts = async (
  host: DoctorHost,
  clients: readonly string[],
  auditChecks: readonly DoctorCheck[],
  toolCount: number,
): Promise<Pick<DoctorFacts, "checks" | "providers" | "skillIdentity">> => {
  const [diagnostics, skillIdentity] = await settleConcurrent([
    collectDoctorDiagnostics(undefined, host, clients),
    Promise.resolve(host.installedSkillIdentity?.(clients)),
  ]);
  return {
    checks: [
      ...diagnostics.checks,
      ...auditChecks.filter(({ name }) => name === "target"),
      ...(skillIdentityAligned(skillIdentity, toolCount)
        ? []
        : [skillIdentityCheck(skillIdentity, toolCount, host.packageRunner)]),
    ],
    providers: doctorProviderState(diagnostics),
    skillIdentity,
  };
};

const configuredDoctorClients = (
  registrations: readonly ClientRegistrationStatus[],
): readonly string[] => [
  ...new Set(
    registrations
      .filter(({ state }) => state !== "missing" && state !== "manual")
      .map(({ client }) => client),
  ),
];

const skillCopiesPresent = (
  identity: InstalledSkillIdentity | undefined,
): boolean =>
  identity !== undefined &&
  (identity.version !== null ||
    identity.issues === undefined ||
    identity.issues.some(({ kind }) => kind !== "missing"));

const registrationAdvisoryChecks = (
  registrations: readonly ClientRegistrationStatus[],
): readonly DoctorCheck[] =>
  registrations.flatMap(({ client, advisory, migration_advisory }) =>
    (
      [
        ["timeout", advisory],
        ["migration", migration_advisory],
      ] as const
    ).flatMap(([kind, detail]) =>
      detail === undefined
        ? []
        : [
            {
              name: `registration_${kind}:${client}`,
              ok: true,
              classification: "healthy" as const,
              detail,
            },
          ],
    ),
  );

const registrationAppleEventsChecks = (
  registrations: readonly ClientRegistrationStatus[],
  platform: NodeJS.Platform,
  hopperPresent: boolean,
): readonly DoctorCheck[] =>
  platform !== "darwin"
    ? []
    : registrations.flatMap((registration) => {
        const { client, command } = registration;
        const displayName = tccDisclaimingClientDisplayName(client);
        const usesHopper =
          hopperPresent || registration.records_hopper_launcher === true;
        return command.length === 0 ||
          registration.manual_conflict !== undefined ||
          displayName === undefined ||
          !usesHopper
          ? []
          : [
              {
                name: `registration_apple_events:${client}`,
                ok: true,
                classification: "healthy" as const,
                detail: `${displayName} starts MCP servers through a helper that can prevent macOS from allowing Hopper automation. For Hopper work in Claude Code, run npx rea-agents@latest setup --client claude_code. You can ask an agent with terminal access to run it and show you the setup plan before you approve it.`,
              },
            ];
      });

interface ProviderSettingSelection {
  readonly provider: string;
  readonly settings: Readonly<Record<string, string>>;
}

const providerSettingSelections = (
  inspections: readonly DoctorProviderInspection[] | undefined,
  configuredHopperPath: string | undefined,
): readonly ProviderSettingSelection[] => [
  ...(inspections ?? [])
    .filter(({ available }) => available)
    .map((inspection) => ({
      provider: inspection.id,
      settings: Object.fromEntries(
        copyableProviderRegistrationSettings(inspection),
      ),
    })),
  ...(configuredHopperPath === undefined
    ? []
    : [
        {
          provider: "hopper",
          settings: { HOPPER_LAUNCHER_PATH: configuredHopperPath },
        },
      ]),
];

const registrationEnvironmentDetail = (
  client: string,
  {
    unrecorded,
    differing,
    unresolved,
  }: NonNullable<ClientRegistrationStatus["provider_settings"]>,
): string =>
  [
    `Provider checks used this terminal's environment; what the server ${client} starts receives is unknown.`,
    ...(unrecorded.length === 0
      ? []
      : [`Its registration does not record ${unrecorded.join(", ")}.`]),
    ...(differing.length === 0
      ? []
      : [`It records other values for ${differing.join(", ")}.`]),
    ...(unresolved.length === 0
      ? []
      : [`REA could not resolve its ${unresolved.join(", ")}.`]),
  ].join(" ");

const registrationEnvironmentChecks = (
  registrations: readonly ClientRegistrationStatus[],
  selections: readonly ProviderSettingSelection[],
): readonly DoctorCheck[] =>
  registrations.flatMap(({ client, provider_settings: settings }) => {
    if (settings === undefined) return [];
    const { unrecorded, differing, unresolved } = settings;
    const names = [...unrecorded, ...differing, ...unresolved];
    return [
      {
        name: `registration_environment:${client}`,
        ok: true,
        classification: "unknown" as const,
        detail: registrationEnvironmentDetail(client, settings),
        details: {
          effective_environment: "unknown",
          providers: selections
            .filter(({ settings: selected }) =>
              names.some((name) => selected[name] !== undefined),
            )
            .map(({ provider }) => provider),
        },
        remediation: `Preview rea setup --client ${client} --skill=false --dry-run from this terminal, apply it to record these settings and restart the client, or read binary_session result.tool_availability in the client.`,
      },
    ];
  });

const closeDoctorHost = async (
  host: DoctorHost,
): Promise<string | AnalysisError | undefined> => {
  try {
    return await host.close?.();
  } catch (cause: unknown) {
    if (cause instanceof AnalysisError) return cause;
    return `Doctor host cleanup failed: ${errorMessage(cause)}`;
  }
};

const doctorReportWithCleanup = (
  report: DoctorReport,
  cleanup: string | AnalysisError,
): DoctorReport => {
  const check: DoctorCheck = {
    name: "doctor-resource-cleanup",
    ok: false,
    classification: "config_drift",
    detail:
      typeof cleanup === "string"
        ? cleanup
        : `${cleanup.message} ${cleanup.cleanupResources.join(", ")}`,
    ...(typeof cleanup === "string"
      ? {}
      : { details: { cleanup_failure: projectAnalysisError(cleanup) } }),
    remediation: "Resolve the reported cleanup failure, then rerun rea doctor.",
  };
  return {
    ...report,
    healthy: false,
    environment_healthy: false,
    ...(report.configured_scope === undefined
      ? {}
      : {
          configured_scope: {
            ...report.configured_scope,
            healthy: false,
            failing_checks: [...report.configured_scope.failing_checks, check],
          },
        }),
    checks: [...report.checks, check],
    ...(report.scope_checks === undefined
      ? {}
      : { scope_checks: [...report.scope_checks, check] }),
  };
};

const collectDoctorIdentity = async (
  host: DoctorHost,
  scope: DoctorScopeReport,
  selections: readonly ProviderSettingSelection[],
): Promise<{
  readonly skillIdentity: InstalledSkillIdentity | undefined;
  readonly checks: readonly DoctorCheck[];
  readonly value: DoctorIdentity;
}> => {
  const skillClientIds =
    scope.skill_clients ??
    (scope.clients.length > 0 ? scope.clients : undefined);
  const [
    resolvedLaunchers,
    resolvedRegistrations,
    installedSkillIdentity,
    defaultCatalogIdentity,
  ] = await settleConcurrent([
    Promise.resolve(host.installationLaunchers?.()),
    Promise.resolve(
      host.clientRegistrations?.(
        scope.clients,
        Object.fromEntries(
          selections.flatMap(({ settings }) => Object.entries(settings)),
        ),
      ),
    ),
    Promise.resolve(host.installedSkillIdentity?.(skillClientIds)),
    loadDefaultCatalogIdentity(),
  ]);
  const launchers = resolvedLaunchers ?? [];
  const registrations = resolvedRegistrations ?? [];
  const skillAligned = skillIdentityAligned(
    installedSkillIdentity,
    defaultCatalogIdentity.counts.mcp_tools,
  );
  return {
    skillIdentity: installedSkillIdentity,
    checks: [
      ...(skillAligned
        ? []
        : [
            skillIdentityCheck(
              installedSkillIdentity,
              defaultCatalogIdentity.counts.mcp_tools,
              host.packageRunner,
            ),
          ]),
      ...registrations
        .filter(
          (registration) =>
            registration.state !== "aligned" && registration.state !== "manual",
        )
        .map(clientRegistrationCheck),
    ],
    value: {
      cli_package_version: PRODUCT_IDENTITY.packageVersion,
      expected_skill_version: PRODUCT_IDENTITY.skillVersion,
      sdk: SDK_IDENTITY,
      catalog: {
        counts: defaultCatalogIdentity.counts,
        digests: defaultCatalogIdentity.digests,
      },
      live_server: {
        state: "unknown",
        remediation:
          "Call binary_session in the active client to inspect the running server identity; a registration whose saved scope omits the session family cannot report it, so include session through rea setup --tool-families and restart first.",
      },
      installations: {
        paths: launchers.map(({ path }) => path),
        state: installationState(launchers),
      },
      skill: {
        installed_version: installedSkillIdentity?.version ?? null,
        installed_tool_count: installedSkillIdentity?.toolCount ?? null,
        state: skillIdentityState(
          installedSkillIdentity,
          defaultCatalogIdentity.counts.mcp_tools,
        ),
        ...(installedSkillIdentity?.issues === undefined
          ? {}
          : { issues: installedSkillIdentity.issues }),
        remediation: skillAligned
          ? null
          : skillIdentityRemediation(
              installedSkillIdentity,
              host.packageRunner,
            ),
      },
      registrations,
    },
  };
};

const skillIdentityAligned = (
  identity: InstalledSkillIdentity | undefined,
  expectedToolCount: number,
): boolean =>
  identity?.version === PRODUCT_IDENTITY.skillVersion &&
  identity.toolCount === expectedToolCount &&
  identity.canonical;

export const skillIdentityState = (
  identity: InstalledSkillIdentity | undefined,
  expectedToolCount: number,
): DoctorSkillState => {
  if (
    identity?.issues?.some(
      ({ kind }) => kind === "unreadable" || kind === "unresolved",
    )
  )
    return "unknown";
  if (
    identity?.issues?.some(
      ({ kind }) => kind === "symbolic_link" || kind === "not_directory",
    )
  )
    return "unmanaged";
  if (identity?.issues?.some(({ kind }) => kind === "stale")) return "stale";
  if (identity?.issues?.some(({ kind }) => kind === "missing"))
    return "missing";
  return identity === undefined
    ? "missing"
    : skillIdentityAligned(identity, expectedToolCount)
      ? "aligned"
      : "stale";
};

const skillIdentityRemediation = (
  identity: InstalledSkillIdentity | undefined,
  packageRunner: DoctorHost["packageRunner"],
): string => {
  const setup = `${packageRunner === undefined ? PRODUCT_IDENTITY.cliBinary : `${packageRunner} ${PRODUCT_IDENTITY.packageName}`} setup`;
  if (identity === undefined)
    return `Run ${setup} --skill-client shared --skill to install the shared REA skill.`;
  const issues = identity.issues;
  if (issues !== undefined && issues.length > 0)
    return issues
      .map(({ path, detail, kind, client }) => {
        const repair =
          kind === "stale" || kind === "missing"
            ? `Run ${setup} --skill-client ${client ?? "shared"} --skill to repair this copy.`
            : "Repair the selected path/profile before rerunning setup, or use --skill=false to configure clients without installing the skill.";
        return `${detail} (${path}). ${repair}`;
      })
      .join(" ");
  return `Run ${setup} to update the installed REA skill.`;
};

const skillIdentityCheck = (
  identity: InstalledSkillIdentity | undefined,
  expectedToolCount: number,
  packageRunner: DoctorHost["packageRunner"],
): DoctorCheck => {
  const issues = identity?.issues;
  const state = skillIdentityState(identity, expectedToolCount);
  return {
    name: "skill:identity",
    ok: false,
    classification: state === "unknown" ? "unknown" : "config_drift",
    detail:
      issues !== undefined && issues.length > 0
        ? `Selected skill identity is ${state}: ${issues.map(({ path }) => path).join(", ")}.`
        : identity === undefined
          ? "Installed REA skill identity is missing."
          : "Installed REA skill identity is stale.",
    remediation: skillIdentityRemediation(identity, packageRunner),
  };
};

export interface DoctorInstallationLauncher {
  readonly path: string;
  readonly installation: string;
}

const installationState = (
  launchers: readonly DoctorInstallationLauncher[],
): DoctorIdentity["installations"]["state"] => {
  const installations = new Set(
    launchers.map(({ installation }) => installation),
  );
  return installations.size === 0
    ? "unknown"
    : installations.size === 1
      ? "single"
      : "multiple";
};

const launcherInstallation = async (
  path: string,
  platform: NodeJS.Platform,
): Promise<string> => {
  const resolved = await realpath(path).catch(() => path);
  return platform === "win32"
    ? win32.dirname(resolved).toLowerCase()
    : posix.dirname(resolved);
};

const PNPM_DLX_KEY_HEX_DIGITS = [64, 32] as const;
const PNPM_DLX_PREPARE = /^[a-z0-9]+-[a-z0-9]+$/u;
const YARN_DLX_TEMP = /^xfs-[0-9a-f]{8,9}$/u;

const packageRunnerBinRoot = (
  segments: readonly string[],
): number | undefined => {
  if (segments.length < 3) return undefined;
  const modules = segments.length - 3;
  const file = segments[modules + 2];
  return segments[modules] === "node_modules" &&
    segments[modules + 1] === ".bin" &&
    file !== undefined &&
    file.length > 0
    ? modules
    : undefined;
};

const pnpmDlxCache = (
  segments: readonly string[],
  modules: number,
): boolean => {
  const leaf = segmentAt(segments, modules - 1);
  const key = segmentAt(segments, modules - 2);
  return (
    segmentAt(segments, modules - 3) === "dlx" &&
    PNPM_DLX_KEY_HEX_DIGITS.some((width) => hexDigits(key, width)) &&
    (leaf === "pkg" || (leaf !== undefined && PNPM_DLX_PREPARE.test(leaf)))
  );
};

const yarnDlxCache = (segments: readonly string[], modules: number): boolean =>
  YARN_DLX_TEMP.test(segmentAt(segments, modules - 2) ?? "") &&
  /^dlx-[0-9]+$/u.test(segmentAt(segments, modules - 1) ?? "");

const packageRunnerCacheShim = (
  path: string,
  platform: NodeJS.Platform,
): boolean => {
  const segments = packageRunnerSegments(path, platform);
  const modules = packageRunnerBinRoot(segments);
  if (modules === undefined) {
    return YARN_DLX_TEMP.test(segmentAt(segments, segments.length - 2) ?? "");
  }
  return (
    npxCache(segments, modules) ||
    pnpmDlxCache(segments, modules) ||
    yarnDlxCache(segments, modules) ||
    bunxCachePackageReference(segments, modules) !== undefined
  );
};

export interface RetainedProviderRequestBudgetResolver extends Pick<
  ProviderRequestBudgetResolver,
  "budgetSettings"
> {
  (
    provider: Parameters<ProviderRequestBudgetResolver>[0],
    environment: Parameters<ProviderRequestBudgetResolver>[1],
    resources: RetainedResourceScope,
    signal: AbortSignal,
  ): ReturnType<ProviderRequestBudgetResolver>;
}

export interface SystemDoctorHostOptions {
  readonly savedDefaults?: ReadonlySet<string> | undefined;
  readonly signal?: AbortSignal;
  readonly platform?: NodeJS.Platform;
  readonly registrationScope?: "user" | "all";
  readonly architecture?: NodeJS.Architecture;
  readonly environment?: NodeJS.ProcessEnv;
  readonly execFileOutput?: typeof execFileOutput;
  readonly selectProviderConfiguration?: (
    resourceScope: RetainedResourceScope,
    signal: AbortSignal,
    clients: readonly string[],
  ) => Promise<DoctorProviderConfiguration>;
  readonly providerInspections?: (
    resourceScope: RetainedResourceScope,
    signal: AbortSignal,
    configuration: DoctorProviderConfiguration,
    providers?: readonly string[],
  ) => Promise<readonly DoctorProviderInspection[]>;
  readonly resolveProviderRequestBudget?: RetainedProviderRequestBudgetResolver;
  readonly linuxDemoRuntimeCheck?: (
    resourceScope: RetainedResourceScope,
    signal: AbortSignal,
    environment: Readonly<NodeJS.ProcessEnv>,
  ) => Promise<DoctorCheck>;
  readonly macHopperPythonCheck?: (input: {
    readonly launcherPath: string;
    readonly run: typeof execFileOutput;
    readonly resourceScope: RetainedResourceScope;
    readonly signal: AbortSignal;
    readonly environment: Readonly<NodeJS.ProcessEnv>;
  }) => Promise<DoctorCheck>;
  readonly desktopBuildFacts?: (
    input: DesktopBuildFactsInput,
  ) => Promise<DesktopBuildFacts>;
}

const runInChildResourceScope = <T>(
  parent: ArtifactResourceScope,
  label: string,
  operation: (child: ArtifactResourceScope) => Promise<T>,
): Promise<T> =>
  parent.track(async () => {
    const child = new ArtifactResourceScope();
    try {
      return await operation(child);
    } finally {
      if (child.hasPending) {
        parent.retain({
          kind: "lease",
          resource: label,
          lease: AnalysisCleanupLease.forCloseOwner(child, label),
        });
      } else {
        await child.close();
      }
    }
  });

export const systemDoctorHost = (
  options: SystemDoctorHostOptions = {},
): DoctorHost => {
  const resources = new ArtifactResourceScope();
  const controller = new AbortController();
  const inspectionSignal =
    options.signal === undefined
      ? controller.signal
      : AbortSignal.any([options.signal, controller.signal]);
  const platform = options.platform ?? HOST_PLATFORM.platform;
  const architecture = options.architecture ?? HOST_PLATFORM.architecture;
  const environment = options.environment ?? process.env;

  const execute = options.execFileOutput ?? execFileOutput;
  const hostExecFileOutput: typeof execFileOutput = (command, args, input) =>
    resources.track(async () => {
      try {
        const output = await execute(command, args, {
          ...input,
          timeout: 10_000,
          maxBuffer: 64 * 1024,
          stopSignal: "SIGTERM",
          signal: inspectionSignal,
        });
        if (inspectionSignal.aborted)
          throw cancelledBy("doctor", inspectionSignal, {
            capturedOutput: {
              stdout: output.stdout,
              stderr: output.stderr,
              stdout_bytes: output.stdoutBytes,
              stderr_bytes: output.stderrBytes,
              exit_code: 0,
              signal: null,
              truncated: false,
            },
          });
        return output;
      } catch (cause: unknown) {
        if (cause instanceof ExecFileOutputCancelledError) {
          const output = execFileOutputFailure(cause);
          throw cancelledBy(
            "doctor",
            carriedReason(cause.cause),
            output === undefined
              ? {}
              : { capturedOutput: execFileFailureCapturedOutput(output) },
          );
        }
        throw cause;
      }
    });
  const homeDirectory = homeDirectoryFromEnvironment(environment, platform);
  const commandEnvironment = { env: environment };
  const packageRunner = invokingPackageRunner(environment, platform);
  const resourceScope: RetainedResourceScope = {
    retain: (owner, resource) =>
      resources.retain({
        kind: "lease",
        resource,
        lease: AnalysisCleanupLease.forCloseOwner(owner, resource),
      }),
    run: (operation) => resources.track(operation),
  };
  const resolveProviderRequestBudget =
    options.resolveProviderRequestBudget === undefined
      ? undefined
      : Object.assign(
          (
            provider: Parameters<ProviderRequestBudgetResolver>[0],
            environment: Parameters<ProviderRequestBudgetResolver>[1],
          ) =>
            options.resolveProviderRequestBudget!(
              provider,
              environment,
              resourceScope,
              inspectionSignal,
            ),
          options.resolveProviderRequestBudget.budgetSettings === undefined
            ? {}
            : {
                budgetSettings:
                  options.resolveProviderRequestBudget.budgetSettings,
              },
        );
  const terminalConfiguration: DoctorProviderConfiguration = {
    environment,
    savedDefaults: options.savedDefaults,
  };
  const selectConfiguration = (clients: readonly string[]) =>
    options.selectProviderConfiguration?.(
      resourceScope,
      inspectionSignal,
      clients,
    ) ?? Promise.resolve(terminalConfiguration);
  const inspectProviders = (
    configuration: DoctorProviderConfiguration,
    providers?: readonly string[],
  ) =>
    options.providerInspections!(
      resourceScope,
      inspectionSignal,
      configuration,
      providers,
    );

  const providerProbeHost = (
    probeEnvironment: Readonly<NodeJS.ProcessEnv>,
  ): DoctorProviderProbeHost => {
    const probeHome =
      probeEnvironment === environment
        ? homeDirectory
        : homeDirectoryFromEnvironment(probeEnvironment, platform);
    const probeCommandEnvironment = { env: probeEnvironment };
    return {
      platform,
      architecture,
      homeDirectory: probeHome,
      ...(probeEnvironment.HOPPER_LAUNCHER_PATH === undefined
        ? {}
        : { configuredHopperPath: probeEnvironment.HOPPER_LAUNCHER_PATH }),
      nativeConfiguration: inspectNativeAnalysisConfiguration(
        snapshotEnvironment(probeEnvironment, platform),
      ),
      ...(probeEnvironment.REA_ILSPY_CMD_PATH === undefined
        ? {}
        : { configuredIlspyCmdPath: probeEnvironment.REA_ILSPY_CMD_PATH }),
      executable: executableFileExists,
      linuxHopperLinkerCheck: (path) =>
        inspectLinuxHopperLinker(
          path,
          hostExecFileOutput,
          probeCommandEnvironment,
        ),
      linuxDemoRuntimeCheck: () =>
        options.linuxDemoRuntimeCheck === undefined
          ? uncomposedLinuxDemoRuntimeCheck()
          : options.linuxDemoRuntimeCheck(
              resourceScope,
              inspectionSignal,
              probeEnvironment,
            ),
      ...(options.macHopperPythonCheck === undefined
        ? {}
        : {
            macHopperPythonCheck: (launcherPath: string) =>
              options.macHopperPythonCheck!({
                launcherPath,
                run: hostExecFileOutput,
                resourceScope,
                signal: inspectionSignal,
                environment: probeEnvironment,
              }),
          }),
      inspectLinuxHopper: (path) =>
        inspectLinuxHopperLauncher(path, probeEnvironment),
      async brewHopperPath() {
        return probeHomebrew(async (command) => {
          let caskroom: string;
          try {
            caskroom = (
              await hostExecFileOutput(
                command,
                ["--caskroom"],
                probeCommandEnvironment,
              )
            ).stdout.trim();
          } catch (cause: unknown) {
            if (cause instanceof AnalysisCancelledError) throw cause;
            void cause;
            return undefined;
          }
          const appdir = await installedCaskAppdir(
            caskroom,
            "hopper-disassembler",
            probeHome,
          );
          return appdir === undefined
            ? undefined
            : appendCallerPath(
                appdir,
                "Hopper Disassembler.app/Contents/MacOS/hopper",
              );
        });
      },
      manualHopperPaths: () =>
        readMacHopperRenamedLauncherCandidates(probeHome),
      async ilspyCmdVersion(path) {
        try {
          await access(path, constants.X_OK);
          return firstIlspyVersionLine(
            (
              await hostExecFileOutput(
                path,
                ["--version"],
                probeCommandEnvironment,
              )
            ).stdout,
          );
        } catch (cause: unknown) {
          if (cause instanceof AnalysisCancelledError) throw cause;
          void cause;
          return undefined;
        }
      },
    };
  };
  const terminalProbeHost = providerProbeHost(environment);
  const host: DoctorHost = {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...terminalProbeHost,
    macosVersion: () =>
      readMacosVersion(hostExecFileOutput, commandEnvironment),
    linuxDistribution: () =>
      readLinuxDistribution(architecture, platform, environment),
    ...(packageRunner === undefined ? {} : { packageRunner }),
    runtime: javaScriptRuntime(process.versions),
    async inspectTarget(path) {
      const { parseBinaryTarget } = await import("./BinaryTargetResolver.js");
      const result = await parseBinaryTarget(path, {
        hostArchitecture: architecture,
      });
      if (result.ok)
        return {
          name: "target",
          ok: true,
          classification: "healthy",
          detail: path,
        };
      const error = result.error;
      const targetError =
        error instanceof BinaryTargetError ? error : undefined;
      return {
        name: "target",
        ok: false,
        classification:
          targetError?.constraint === "target_in_use"
            ? "runtime_failure"
            : targetError?.constraint !== undefined
              ? "unsupported_target"
              : "config_drift",
        detail: path,
        details: {
          reason: targetError?.reason ?? error.message,
          ...(targetError?.constraint === undefined
            ? {}
            : { constraint: targetError.constraint }),
        },
        remediation: analysisErrorRemediationAction(error),
      };
    },
    ...(options.providerInspections === undefined
      ? {}
      : {
          providerInspections: (clients, providers) =>
            resources.track(async () =>
              inspectProviders(await selectConfiguration(clients), providers),
            ),
        }),
    ...(options.selectProviderConfiguration === undefined
      ? {}
      : {
          forProviderDiagnostics: (clients) =>
            resources.track(async () => {
              const configuration = await selectConfiguration(clients);
              return {
                configuration,
                host: {
                  ...(configuration.environment === environment
                    ? terminalProbeHost
                    : providerProbeHost(configuration.environment)),
                  ...(options.providerInspections === undefined
                    ? {}
                    : {
                        providerInspections: (_clients, providers) =>
                          resources.track(() =>
                            inspectProviders(configuration, providers),
                          ),
                      }),
                },
              };
            }),
        }),
    ...(resolveProviderRequestBudget === undefined
      ? {}
      : { resolveProviderRequestBudget }),
    async installationLaunchers() {
      try {
        const command = platform === "win32" ? "where" : "which";
        const arguments_ = platform === "win32" ? ["rea"] : ["-a", "rea"];
        const paths = uniqueLines(
          (await hostExecFileOutput(command, arguments_, commandEnvironment))
            .stdout,
        ).filter((path) => !packageRunnerCacheShim(path, platform));
        return await Promise.all(
          paths.map(async (path) => ({
            path,
            installation: await launcherInstallation(path, platform),
          })),
        );
      } catch (cause: unknown) {
        if (cause instanceof AnalysisCancelledError) throw cause;
        void cause;
        return [];
      }
    },
    installedSkillIdentity: (clientIds) =>
      runInChildResourceScope(resources, "skill-identity", (child) =>
        readInstalledSkillIdentity(
          homeDirectory,
          clientIds,
          environment,
          platform,
          child,
        ),
      ),
    close: async () => {
      controller.abort(OwnerCancellation.startupOwnerClosed);
      try {
        await resources.close();
        return undefined;
      } catch (cause: unknown) {
        const observation = ArtifactReaderFailure.cleanupObservation(
          cause,
          "doctor resources",
        );
        const failure = new ProviderCleanupError(
          "rea",
          observation.resources,
          { reason: observation.reason },
          { cause, operation: "doctor" },
        );
        bindArtifactFileCleanup(cause, failure);
        throw failure;
      }
    },
    clientRegistrations: (
      selectedClientIds,
      providerSettings,
      ownedProviderSetting,
      observeProbeSetting,
    ) =>
      runInChildResourceScope(resources, "client-registrations", (child) =>
        readClientRegistrationStatuses(homeDirectory, undefined, {
          platform,
          environment,
          signal: inspectionSignal,
          resources: child,
          ...(options.registrationScope === undefined
            ? {}
            : { scope: options.registrationScope }),
          ...(selectedClientIds === undefined ? {} : { selectedClientIds }),
          ...(ownedProviderSetting === undefined
            ? {}
            : { ownedProviderSetting }),
          ...(observeProbeSetting === undefined ? {} : { observeProbeSetting }),
          ...(providerSettings === undefined
            ? {}
            : {
                providerSettings: registrationSpelledSettings(
                  omitEnvironmentSettings(
                    providerSettings,
                    options.savedDefaults,
                  ),
                  environment,
                ),
              }),
          ...(resolveProviderRequestBudget === undefined
            ? {}
            : {
                resolveProviderRequestBudget,
              }),
        }),
      ),
  };
  const readFacts = options.desktopBuildFacts;
  return readFacts === undefined
    ? host
    : {
        ...host,
        desktopBuildFacts: (clientIds) =>
          runInChildResourceScope(resources, "desktop-build-facts", (child) =>
            readFacts({
              environment,
              platform,
              signal: inspectionSignal,
              resources: child,
              run: hostExecFileOutput,
              clientIds: clientIds ?? [],
              registrations:
                clientIds === undefined
                  ? host.clientRegistrations!
                  : (_, ...settings) =>
                      host.clientRegistrations!(
                        { only: clientIds },
                        ...settings,
                      ),
            }),
          ),
      };
};

const readMacosVersion = async (
  run: typeof execFileOutput,
  options: { readonly env: NodeJS.ProcessEnv },
): Promise<string | undefined> => {
  try {
    return (
      await run("/usr/bin/sw_vers", ["-productVersion"], options)
    ).stdout.trim();
  } catch (cause: unknown) {
    if (cause instanceof AnalysisCancelledError) throw cause;
    void cause;
    return undefined;
  }
};

const executableFileExists = async (path: string): Promise<boolean> => {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch (cause: unknown) {
    if (cause instanceof AnalysisCancelledError) throw cause;
    void cause;
    return false;
  }
};

const inspectLinuxHopperLinker = async (
  path: string,
  run: typeof execFileOutput,
  options: { readonly env: NodeJS.ProcessEnv },
): Promise<DoctorCheck> => {
  const name = "hopper-shared-libraries";
  try {
    const linked = await run("ldd", [path], options);
    const ready = linuxSharedLibrariesAvailable(
      `${linked.stdout}\n${linked.stderr}`,
    );
    return {
      name,
      ok: ready,
      classification: ready ? "healthy" : "missing_dependency",
      detail: path,
      ...(ready
        ? {}
        : {
            remediation:
              "Install the missing shared libraries reported by ldd for this Hopper launcher, then rerun rea doctor.",
            details: { path, stdout: linked.stdout, stderr: linked.stderr },
          }),
    };
  } catch (cause: unknown) {
    if (cause instanceof AnalysisCancelledError) throw cause;
    const output = execFileOutputFailure(cause);
    return {
      name,
      ok: false,
      classification: "unknown",
      detail: `${path}: ${errorMessage(cause)}`,
      remediation:
        "Ensure ldd can inspect the selected Hopper launcher, then rerun rea doctor.",
      details: {
        path,
        ...(output === undefined
          ? {}
          : { captured_output: { ...execFileFailureCapturedOutput(output) } }),
      },
    };
  }
};

const uncomposedLinuxDemoRuntimeCheck = (): Promise<DoctorCheck> =>
  Promise.resolve({
    name: "hopper-demo-runtime",
    ok: false,
    classification: "config_drift",
    detail: "Linux Hopper private-display diagnostics were not composed",
    remediation: "Run rea doctor through the production CLI adapter.",
  });

const uniqueLines = (value: string): string[] => [
  ...new Set(
    value
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  ),
];

const firstIlspyVersionLine = (value: string): string | undefined =>
  uniqueLines(value).find((line) => line.startsWith("ilspycmd:"));
