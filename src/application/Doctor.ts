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
  ArtifactResourceRetryFailure,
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
  type ClientRegistrationStatus,
} from "./ClientRegistrationStatus.js";
import type { ProviderRequestBudgetResolver } from "./ClientRegistrationEnvironment.js";
import { invokingPackageRunner } from "./ClientRegistrationIdentity.js";
import {
  copyableProviderRegistrationSettings,
  registrationSpelledSettings,
} from "./SetupRegistrationEnvironment.js";
import { collectDoctorDiagnostics } from "./DoctorDiagnostics.js";
import {
  clientRegistrationCheck,
  configuredDoctorScope,
  doctorHealthy,
  normalizeDoctorScope,
  scopeDoctorChecks,
  selectConfiguredDoctorScope,
  type DoctorConfiguredScopeReport,
  type DoctorProviderState,
  type DoctorScopeReport,
} from "./DoctorScope.js";
import { selectedDesktopBuildChecks } from "./DesktopBuildDoctor.js";
import type {
  DesktopBuildFacts,
  DesktopBuildFactsInput,
  OwnedProviderSetting,
} from "../ports/DesktopBuildHost.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { settleConcurrent } from "./settleConcurrent.js";
import {
  hexDigits,
  npxCache,
  packageRunnerSegments,
  segmentAt,
} from "./PackageRunnerCachePath.js";

/** One selected provider configuration observed by every readiness probe. */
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

/** Read-only host capabilities required by diagnostics. */
export interface DoctorHost {
  readonly signal?: AbortSignal;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly runtime: JavaScriptRuntime;
  readonly homeDirectory: string;
  readonly configuredHopperPath?: string;
  /**
   * Settings `parseConfig` rejects before native analysis starts.
   * Undefined means this host did not run that admission.
   */
  readonly nativeConfiguration?: NativeAnalysisConfigurationInspection;
  readonly configuredIlspyCmdPath?: string;
  /** Package runner (npx/bunx) that launched this process, when one did. */
  readonly packageRunner?: NonNullable<
    ReturnType<typeof invokingPackageRunner>
  >;
  macosVersion(): Promise<string | undefined>;
  linuxDistribution(): Promise<LinuxDistribution | undefined>;
  /** Route-specific target admission details from the host. */
  inspectTarget(path: string): Promise<DoctorCheck>;
  /** Filesystem presence only; linker readiness must not select another launcher. */
  executable(path: string): Promise<boolean>;
  linuxHopperLinkerCheck?(path: string): Promise<DoctorCheck>;
  inspectLinuxHopper(
    path: string,
  ): Promise<Result<VerifiedLinuxHopperLauncher, HopperReleaseError>>;
  linuxDemoRuntimeCheck(): Promise<DoctorCheck>;
  /** Homebrew cask launcher; consulted only where macOS bundles are probed. */
  brewHopperPath(): Promise<string | undefined>;
  /** Renamed `Hopper*.app` launchers; consulted only where macOS bundles are probed. */
  manualHopperPaths(): Promise<readonly string[]>;
  providerInspections?(
    clients: readonly string[],
  ): Promise<readonly DoctorProviderInspection[]>;
  /** Select the provider-only view while retaining this host's other authority. */
  forProviderDiagnostics?(clients: readonly string[]): Promise<{
    readonly host: DoctorProviderProbeHost;
    readonly configuration: DoctorProviderConfiguration;
  }>;
  /** Resolve a parsed upstream request budget from the effective client environment. */
  resolveProviderRequestBudget?: ProviderRequestBudgetResolver;
  /** `rea` launchers in PATH order, each with the installation it resolves to. */
  installationLaunchers?(): Promise<readonly DoctorInstallationLauncher[]>;
  /** Undefined checks installed skill roots; explicit selections stay scoped. */
  installedSkillIdentity?(
    clientIds: readonly string[] | undefined,
  ): Promise<InstalledSkillIdentity | undefined>;
  close?(): Promise<string | undefined>;
  clientRegistrations?(
    selectedClientIds?: readonly string[],
    providerSettings?: Readonly<Record<string, string>>,
    ownedProviderSetting?: OwnedProviderSetting,
    observeProbeSetting?: (client: string, name: string, value: string) => void,
  ): Promise<readonly ClientRegistrationStatus[]>;
  ilspyCmdVersion?(path: string): Promise<string | undefined>;
  /** Desktop build host facts; read only when that scope is selected. */
  desktopBuildFacts?(clientIds: readonly string[]): Promise<DesktopBuildFacts>;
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
  | "macosVersion"
  | "linuxDistribution"
  | "inspectLinuxHopper"
  | "linuxDemoRuntimeCheck"
  | "brewHopperPath"
  | "manualHopperPaths"
  | "providerInspections"
  | "ilspyCmdVersion"
>;

/** Effective settings of the path-based checks. */
export type StaticDoctorProviderSettings = Readonly<
  Partial<
    Record<
      "HOPPER_LAUNCHER_PATH" | "REA_ILSPY_CMD_PATH" | "REA_WABT_BIN_DIRECTORY",
      DoctorProviderSetting
    >
  >
>;

/** Structured result returned by the read-only doctor workflow. */
export interface DoctorReport {
  readonly healthy: boolean;
  readonly environment_healthy: boolean;
  readonly scope: DoctorScopeReport;
  /**
   * Checks that decide `healthy` in an explicit scope. Absent in audit-wide
   * mode, where every check in `checks` is in scope.
   */
  readonly scope_checks?: readonly DoctorCheck[];
  readonly informational_checks: readonly DoctorCheck[];
  /** Audit-wide reports only: the set-up workflow and the command scoped to it. */
  readonly configured_scope?: DoctorConfiguredScopeReport;
  readonly hopperPath?: string;
  readonly staticProviderSettings?: StaticDoctorProviderSettings;
  readonly providerInspections?: readonly DoctorProviderInspection[];
  readonly checks: readonly DoctorCheck[];
  readonly identity?: DoctorIdentity;
}

/** Caller-selected readiness boundary; omitted values retain audit semantics. */
export interface DoctorScope {
  readonly clients?: readonly string[];
  readonly skillClients?: readonly string[];
  readonly providers?: readonly string[];
  readonly skill?: boolean;
}

/** Installed-package, skill, client, and runtime identity observations. */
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
  /** Package default advertisement; the active server reports its selected profile. */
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

/**
 * Check requirements and an optional target without mutating the host.
 * Every failed check includes remediation suitable for either the one-shot CLI
 * or an agent consuming the structured result.
 */
export const runDoctor = async (
  target?: string,
  selectedHost?: DoctorHost,
  requestedScope?: DoctorScope,
): Promise<DoctorReport> =>
  selectedHost === undefined
    ? runDoctorOwned(target, systemDoctorHost(), requestedScope)
    : inspectDoctor(target, selectedHost, requestedScope);

/** Inspect with a host whose lifetime belongs to this operation. */
export const runDoctorOwned = async (
  target: string | undefined,
  host: DoctorHost,
  requestedScope?: DoctorScope,
): Promise<DoctorReport> => {
  let report: DoctorReport;
  try {
    report = await inspectDoctor(target, host, requestedScope);
  } catch (cause: unknown) {
    const cleanup = await closeDoctorHost(host);
    if (cleanup !== undefined && cause instanceof AnalysisError) {
      const cleanupError =
        typeof cleanup === "string"
          ? new ProviderCleanupError(
              "rea",
              [],
              { reason: cleanup },
              { operation: "doctor" },
            )
          : cleanup;
      throw analysisErrorWithCleanupDependencies(cause, cleanupError, "doctor");
    }
    if (cleanup !== undefined)
      throw new AggregateError(
        [cause, typeof cleanup === "string" ? new Error(cleanup) : cleanup],
        "Doctor failed and its resource cleanup remains incomplete.",
        { cause },
      );
    throw cause;
  }
  const cleanup = await closeDoctorHost(host);
  if (cleanup === undefined && report.healthy && host.signal?.aborted)
    throw cancelledBy("doctor", host.signal, {
      diagnostics: { doctor_report: jsonValueSchema.parse(report) },
    });
  return cleanup === undefined
    ? report
    : doctorReportWithCleanup(report, cleanup);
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

/** Everything one doctor run observes; it depends on the target and the clients only. */
interface DoctorFacts {
  readonly checks: readonly DoctorCheck[];
  readonly identity: DoctorIdentity;
  /** The skill copies read for this run's clients, before projection. */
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
  const {
    checks: diagnosticChecks,
    hopperPath,
    configuredHopperPath,
    staticProviderSettings,
    providerInspections,
  } = await collectDoctorDiagnostics(target, host, scope.clients);
  const providers = doctorProviderState(diagnosticChecks, {
    hopperPath,
    configuredHopperPath,
    providerInspections,
  });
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
      ...registrationEnvironmentChecks(
        identity.value.registrations,
        selections,
      ),
      ...(await selectedDesktopBuildChecks(host, scope, identity.value.skill)),
    ],
    identity: identity.value,
    skillIdentity: identity.skillIdentity,
    providers,
    ...(hopperPath === undefined ? {} : { hopperPath }),
    ...(staticProviderSettings === undefined ? {} : { staticProviderSettings }),
  };
};

/** Hopper and provider readiness from one diagnostic collection. */
const doctorProviderState = (
  checks: readonly DoctorCheck[],
  diagnostics: {
    readonly hopperPath?: string | undefined;
    readonly configuredHopperPath?: string | undefined;
    readonly providerInspections?:
      | readonly DoctorProviderInspection[]
      | undefined;
  },
): DoctorProviderState => ({
  hopperAvailable:
    diagnostics.hopperPath !== undefined &&
    checks
      .filter(({ name }) => name.startsWith("hopper"))
      .every(({ ok }) => ok),
  hopperConfigured: diagnostics.configuredHopperPath !== undefined,
  hopperDiscovered: diagnostics.hopperPath !== undefined,
  providerInspections: diagnostics.providerInspections,
});

/**
 * Judge the configured workflow from the facts its suggested command collects.
 * Selected clients change two of them: one client's registration can supply
 * the provider settings, and their skill copies replace every installed copy.
 * Those are read again for the clients; registrations, the target and the
 * catalog do not depend on the selection, so the audit's are reused.
 */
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
    // Pin the release that produced this report, as setup registers it.
    launcher:
      host.packageRunner === undefined
        ? ["rea"]
        : host.packageRunner === "npx"
          ? ["npx", "-y", PRODUCT_IDENTITY.registrationPackageSpecifier]
          : ["bunx", PRODUCT_IDENTITY.registrationPackageSpecifier],
  });
};

/** The provider and skill facts an explicit scope with these clients collects. */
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
        : [skillIdentityCheck(skillIdentity, toolCount)]),
    ],
    providers: doctorProviderState(diagnostics.checks, diagnostics),
    skillIdentity,
  };
};

/** Registered clients: any registration state except missing or manual. */
const configuredDoctorClients = (
  registrations: readonly ClientRegistrationStatus[],
): readonly string[] => [
  ...new Set(
    registrations
      .filter(({ state }) => state !== "missing" && state !== "manual")
      .map(({ client }) => client),
  ),
];

/**
 * Whether any read skill copy exists. A partial install reports aggregate
 * state "missing" through its missing-copy issues, yet still has a present
 * copy (a manifest version or a non-missing issue), which must stay selected.
 */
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

/** Settings an available provider's checks in this report relied on. */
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
  // Startup probes the fixed and renamed locations on its own, so only an
  // explicit path is something this terminal selected for the server.
  ...(configuredHopperPath === undefined
    ? []
    : [
        {
          provider: "hopper",
          settings: { HOPPER_LAUNCHER_PATH: configuredHopperPath },
        },
      ]),
];

/** Render what the registration comparison established without inferring its effective environment. */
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

/**
 * Report what the registration's file leaves out without gating health:
 * doctor cannot observe the environment the client actually passes on.
 */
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
    // The suggested scope would also report this finalization failure.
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
        // `binary_session` is advertised only when the saved scope includes
        // `session`, so the remediation also names the scope requirement: doctor
        // cannot see the saved selection here, and one sentence has to fit both
        // a complete registration and a scope that omits the session family.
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
          : skillIdentityRemediation(installedSkillIdentity),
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

const skillIdentityState = (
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
): string => {
  const issues = identity?.issues;
  if (issues !== undefined && issues.length > 0)
    return issues
      .map(({ path, detail, kind, client }) => {
        const repair =
          kind === "stale" || kind === "missing"
            ? `Run rea setup --skill-client ${client ?? "shared"} --skill to repair this copy.`
            : "Repair the selected path/profile before rerunning setup, or use --skill=false to configure clients without installing the skill.";
        return `${detail} (${path}). ${repair}`;
      })
      .join(" ");
  return "Run rea setup to update the installed REA skill.";
};

const skillIdentityCheck = (
  identity: InstalledSkillIdentity | undefined,
  expectedToolCount: number,
): DoctorCheck => {
  const issues = identity?.issues;
  const state = skillIdentityState(identity, expectedToolCount);
  return {
    name: "skill:identity",
    ok: false,
    // An unreadable or unresolved copy is unknown, not proven drift.
    classification: state === "unknown" ? "unknown" : "config_drift",
    detail:
      issues !== undefined && issues.length > 0
        ? `Selected skill identity is ${state}: ${issues.map(({ path }) => path).join(", ")}.`
        : identity === undefined
          ? "Installed REA skill identity is missing."
          : "Installed REA skill identity is stale.",
    remediation: skillIdentityRemediation(identity),
  };
};

/** A PATH launcher and the installation identity its host resolved it to. */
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

/**
 * One installation is one launcher directory after symlink resolution. npm
 * writes `rea`, `rea.cmd` and `rea.ps1` side by side on Windows, where `where`
 * lists each and directory spelling is case-insensitive; PATH can also reach
 * one launcher through a symlinked directory. An unresolvable launcher keeps
 * its listed path rather than joining another installation.
 */
const launcherInstallation = async (
  path: string,
  platform: NodeJS.Platform,
): Promise<string> => {
  const resolved = await realpath(path).catch(() => path);
  return platform === "win32"
    ? win32.dirname(resolved).toLowerCase()
    : posix.dirname(resolved);
};

/** pnpm dlx used a 64-digit sha256 key, then a 32-digit key. */
const PNPM_DLX_KEY_HEX_DIGITS = [64, 32] as const;
/** pnpm's prepare directory is `<time>-<pid>` in hex, later base36. */
const PNPM_DLX_PREPARE = /^[a-z0-9]+-[a-z0-9]+$/u;
/**
 * Yarn's temp name is `xfs-` plus 8 hex digits. `Math.ceil` of the generator's
 * range can yield the 9-digit value `100000000`.
 */
const YARN_DLX_TEMP = /^xfs-[0-9a-f]{8,9}$/u;
/** POSIX bunx cache root. A scoped package adds one directory under it. */
const BUNX_CACHE_DIR = /^\.bunx-[0-9]+$/u;
/**
 * Windows bunx, and older POSIX bunx, use one temp directory
 * `bunx-<uid>-<package>`. A scoped name puts a slash after the scope.
 */
const BUNX_TEMP_DIR = /^bunx-[0-9]+-.+$/u;

/** Index of `node_modules` when the path ends at `node_modules/.bin/<file>`. */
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

/**
 * Yarn dlx reaches the launcher one of two ways. The temp tree lands at
 * `xfs-<hex>/dlx-<pid>/node_modules/.bin/<bin>`, but Yarn Berry's default PnP
 * linker writes a `<bin>` wrapper directly in a second `xfs-<hex>` directory
 * and puts only that directory on `PATH`. Both wrappers are regenerated per
 * run. This matcher handles the project tree; the bare wrapper must have
 * the temporary directory as its immediate parent.
 */
const yarnDlxCache = (segments: readonly string[], modules: number): boolean =>
  YARN_DLX_TEMP.test(segmentAt(segments, modules - 2) ?? "") &&
  /^dlx-[0-9]+$/u.test(segmentAt(segments, modules - 1) ?? "");

const bunxCache = (segments: readonly string[], modules: number): boolean =>
  BUNX_TEMP_DIR.test(segmentAt(segments, modules - 1) ?? "") ||
  BUNX_TEMP_DIR.test(segmentAt(segments, modules - 2) ?? "") ||
  BUNX_CACHE_DIR.test(segmentAt(segments, modules - 2) ?? "") ||
  BUNX_CACHE_DIR.test(segmentAt(segments, modules - 3) ?? "");

/**
 * A package runner's cache shim names no installation of its own. npm, pnpm,
 * Yarn, and Bun extract the package under a cache directory that a later run
 * or a cache prune replaces, so listing that PATH entry beside a global
 * launcher made doctor report two installations of one package.
 *
 * The listed path ends at `node_modules/.bin/<bin>` under one of:
 * - npm exec: `_npx/<16 hex>`
 * - pnpm dlx: `dlx/<64 or 32 hex>/pkg` or `dlx/<64 or 32 hex>/<time>-<pid>`
 * - yarn dlx: `xfs-<8 or 9 hex>/dlx-<pid>`
 * - bunx: `.bunx-<uid>/<package>` or `bunx-<uid>-<package>`
 *
 * Yarn also writes a `<bin>` wrapper directly in a bare `xfs-<8 or 9 hex>`
 * directory, so its segment is matched on the listed path itself.
 *
 * A directory that is only named `_npx`, `dlx`, or `.bun` is not a cache.
 */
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
    bunxCache(segments, modules)
  );
};

/**
 * A provider request budget resolver with its retained resource scope and
 * cancellation signal, as an outer adapter supplies it. The declared read
 * set travels with it into the 2-parameter registration derivation.
 */
export interface RetainedProviderRequestBudgetResolver {
  (
    provider: Parameters<ProviderRequestBudgetResolver>[0],
    environment: Parameters<ProviderRequestBudgetResolver>[1],
    resources: RetainedResourceScope,
    signal: AbortSignal,
  ): ReturnType<ProviderRequestBudgetResolver>;
  /** Environment settings this resolver may read; see the base contract. */
  readonly budgetSettings?: ProviderRequestBudgetResolver["budgetSettings"];
}

type SystemDoctorProviderInspection = (
  resourceScope: RetainedResourceScope,
  signal: AbortSignal,
  clients: readonly string[],
  configuration: DoctorProviderConfiguration,
) => Promise<readonly DoctorProviderInspection[]>;

/** Optional outer-adapter diagnostics composed without reversing dependencies. */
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
  /** Ordered groups pass the shared cleanup gate between provider inspections. */
  readonly providerInspections?:
    | SystemDoctorProviderInspection
    | readonly SystemDoctorProviderInspection[];
  /** Construct fresh ordered groups for each selected-client inspection. */
  readonly providerInspectionGroups?: (
    clients: readonly string[],
  ) => readonly SystemDoctorProviderInspection[];
  readonly resolveProviderRequestBudget?: RetainedProviderRequestBudgetResolver;
  readonly linuxDemoRuntimeCheck?: (
    resourceScope: RetainedResourceScope,
    signal: AbortSignal,
    environment: Readonly<NodeJS.ProcessEnv>,
  ) => Promise<DoctorCheck>;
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

/** Create diagnostics backed by the current process and host commands. */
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
  // These commands report short host facts, not analysis output. Reuse the
  // ILSpy probe's ten-second allowance and bound each captured stream to 64 KiB.
  // Baseline diagnostics must work without provider ownership prerequisites.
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
  const providerInspectionGroups =
    options.providerInspections === undefined
      ? undefined
      : typeof options.providerInspections === "function"
        ? [options.providerInspections]
        : options.providerInspections;
  const hasProviderInspections =
    providerInspectionGroups !== undefined ||
    options.providerInspectionGroups !== undefined;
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
          // Carry the declared read set through the 2-parameter adaptation,
          // so the budget gate stays fail-closed only for settings this
          // resolver may actually read.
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
  const selectConfiguration = (
    clients: readonly string[],
    scope: RetainedResourceScope,
  ) => {
    if (controller.signal.aborted)
      return Promise.reject(cancelledBy("doctor", inspectionSignal));
    return (
      options.selectProviderConfiguration?.(scope, inspectionSignal, clients) ??
      Promise.resolve(terminalConfiguration)
    );
  };
  const createProviderResources = (): ArtifactResourceScope => {
    const child = new ArtifactResourceScope();
    // Selection can retain an owner before the provider view is consumed.
    resources.retain({
      kind: "lease",
      resource: "provider-inspections",
      lease: AnalysisCleanupLease.forCloseOwner(child, "provider-inspections"),
    });
    return child;
  };
  const retainedProviderScope = (
    child: ArtifactResourceScope,
  ): RetainedResourceScope => ({
    retain: (owner, resource) =>
      child.retain({
        kind: "lease",
        resource,
        lease: AnalysisCleanupLease.forCloseOwner(owner, resource),
      }),
    // Sibling probes must not drain each other's owners.
    run: (operation) => child.track(operation),
  });
  const inspectProviders = async (
    clients: readonly string[],
    configuration?: DoctorProviderConfiguration,
    selectedResources?: ArtifactResourceScope,
  ): Promise<readonly DoctorProviderInspection[]> => {
    const groups =
      options.providerInspectionGroups?.(clients) ??
      providerInspectionGroups ??
      [];
    const inspections: DoctorProviderInspection[] = [];
    let completedGroups = 0;
    let admitted = false;
    try {
      await resources.track(async () => {
        const providerResources =
          selectedResources ?? createProviderResources();
        const providerScope = retainedProviderScope(providerResources);
        const selectedConfiguration =
          configuration ?? (await selectConfiguration(clients, providerScope));
        for (const inspect of groups) {
          admitted = false;
          // Selection and completed groups share this invocation's cleanup
          // gate; concurrent host facts keep their independent scopes.
          inspections.push(
            ...(await providerResources.run(async () => {
              if (controller.signal.aborted)
                throw cancelledBy("doctor", inspectionSignal);
              admitted = true;
              return inspect(
                providerScope,
                inspectionSignal,
                clients,
                selectedConfiguration,
              );
            })),
          );
          completedGroups++;
        }
      });
    } catch (cause: unknown) {
      const failure =
        cause instanceof ArtifactResourceRetryFailure
          ? doctorResourceCleanupFailure(cause)
          : !admitted &&
              controller.signal.aborted &&
              cause instanceof ArtifactReaderFailure
            ? cancelledBy("doctor", inspectionSignal)
            : cause;
      if (failure instanceof AnalysisError) {
        const partial = failure.diagnostics?.provider_inspections;
        failure.retainDiagnostics({
          provider_inspections: [
            ...inspections.map((inspection) =>
              jsonValueSchema.parse(inspection),
            ),
            ...(Array.isArray(partial) ? partial : []),
          ],
          provider_inspection_groups: {
            completed: completedGroups,
            total: groups.length,
          },
        });
      }
      throw failure;
    }
    return inspections;
  };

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
      // The platform facts are host-scoped, not environment-scoped: a selected
      // client's environment changes paths and settings, not the machine.
      macosVersion: () =>
        readMacosVersion(hostExecFileOutput, commandEnvironment),
      linuxDistribution: () => readLinuxDistribution(architecture),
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
      inspectLinuxHopper: (path) =>
        inspectLinuxHopperLauncher(path, probeEnvironment),
      async brewHopperPath() {
        return probeHomebrew(async (command) => {
          let caskroom: string;
          try {
            // Without a cask argument, `--caskroom` does not load Homebrew's
            // cask API, so doctor writes no Homebrew cache files.
            caskroom = (
              await hostExecFileOutput(
                command,
                ["--caskroom"],
                probeCommandEnvironment,
              )
            ).stdout.trim();
          } catch (cause: unknown) {
            if (cause instanceof AnalysisCancelledError) throw cause;
            // best-effort cleanup: optional Homebrew probing; absence means uninstalled.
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
          // best-effort cleanup: optional version probing; failure means unavailable.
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
    ...(packageRunner === undefined ? {} : { packageRunner }),
    runtime: javaScriptRuntime(process.versions),
    async inspectTarget(path) {
      const { parseBinaryTarget } = await import("./BinaryTargetResolver.js");
      const result = await parseBinaryTarget(path, {
        cwd: process.cwd(),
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
          targetError?.constraint !== undefined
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
    ...(!hasProviderInspections
      ? {}
      : {
          providerInspections: (clients) => inspectProviders(clients),
        }),
    ...(options.selectProviderConfiguration === undefined
      ? {}
      : {
          forProviderDiagnostics: (clients) =>
            resources.track(async () => {
              const providerResources = createProviderResources();
              const configuration = await selectConfiguration(
                clients,
                retainedProviderScope(providerResources),
              );
              return {
                configuration,
                host: {
                  ...(configuration.environment === environment
                    ? terminalProbeHost
                    : providerProbeHost(configuration.environment)),
                  ...(!hasProviderInspections
                    ? {}
                    : {
                        providerInspections: () =>
                          inspectProviders(
                            clients,
                            configuration,
                            providerResources,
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
        // best-effort cleanup: optional path probing; failure means none found.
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
        throw doctorResourceCleanupFailure(cause);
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
              clientIds,
              registrations: host.clientRegistrations!,
            }),
          ),
      };
};

const doctorResourceCleanupFailure = (cause: unknown): ProviderCleanupError => {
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
  return failure;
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
    // best-effort cleanup: optional OS version probing; failure means unknown.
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
    // best-effort cleanup: optional executable probing; failure means unavailable.
    void cause;
    return false;
  }
};

/** Inspect the selected launcher without letting a failure change its identity. */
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
