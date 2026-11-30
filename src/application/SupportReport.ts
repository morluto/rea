import { hostname as osHostname, tmpdir, userInfo } from "node:os";

import { PRODUCT_IDENTITY, SDK_IDENTITY } from "../identity.js";
import { loadDefaultCatalogIdentity } from "../contracts/catalog/defaultCatalogIdentity.js";
import { uniqueSorted } from "../domain/canonicalOrdering.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import {
  AnalysisCancelledError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import {
  DESKTOP_BUILD_PROVIDER_ID,
  isDesktopBuildCheck,
  type DoctorProviderId,
} from "../domain/doctorProviderIds.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { ok } from "../domain/result.js";
import type { JavaScriptRuntime } from "../domain/runtimeVersion.js";
import {
  SUPPORT_REPORT_EXCLUDED_BY_DEFAULT,
  SUPPORT_REPORT_REDACTION_LIMITATIONS,
  SUPPORT_REPORT_SCHEMA_VERSION,
  collectSupportReportRedactionContext,
  createSupportReportRedactor,
  supportReportSchema,
  type SupportReport,
  type SupportReportCheck,
  type SupportReportClient,
  type SupportReportProvider,
  type SupportReportRedactor,
  type SupportReportSkill,
} from "../domain/supportReport.js";
import { versionReport } from "../domain/versionReport.js";
import type { DesktopBuildFacts } from "../ports/DesktopBuildHost.js";
import type {
  DoctorCheck,
  DoctorProviderInspection,
} from "../ports/DoctorProviderInspection.js";
import { finalizedResult, runOwned } from "../providers/runOwned.js";
import type { ClientRegistrationStatus } from "./ClientRegistrationStatus.js";
import {
  desktopBuildChecks,
  isDesktopBuildInformationalCheck,
} from "./DesktopBuildDoctor.js";
import type { DoctorHost } from "./Doctor.js";
import {
  collectRequestedProviderDiagnostics,
  hostCheck,
  nodeCheck,
  runtimeConfigurationChecks,
} from "./DoctorDiagnostics.js";
import type { LinuxDistribution } from "./LinuxHopper.js";
import type { InstalledSkillIdentity } from "./SetupSkill.js";
import { classifyInstalledSkillState } from "./SkillIdentityState.js";
import { manualRegistrationRemediation } from "./SupportedClients.js";
import { settleConcurrent } from "./settleConcurrent.js";

/** Caller-selected scope for an opt-in redacted support report. */
export interface SupportReportRequest {
  readonly host?: boolean | undefined;
  readonly skill?: boolean | undefined;
  readonly clients?: readonly string[] | undefined;
  readonly providers?: readonly DoctorProviderId[] | undefined;
  /** Must be true before any requested provider readiness probe executes. */
  readonly approveProviderProbes?: boolean | undefined;
}

/** Provider probe results scoped exclusively to requested providers. */
export interface SupportReportProviderProbeResult {
  readonly checks: readonly DoctorCheck[];
  readonly hopperPath?: string | undefined;
  readonly configuredHopperPath?: string | undefined;
  readonly providerInspections?:
    | readonly DoctorProviderInspection[]
    | undefined;
  readonly providerEnvironment?: Readonly<NodeJS.ProcessEnv> | undefined;
  readonly knownPaths?: readonly string[] | undefined;
  readonly desktopBuildChecks?: readonly DoctorCheck[] | undefined;
}

/** Read-only host capabilities required by support report generation. */
export interface SupportReportHost {
  readonly signal?: AbortSignal | undefined;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly runtime: JavaScriptRuntime;
  readonly homeDirectory: string;
  readonly currentWorkingDirectory?: string | undefined;
  readonly temporaryDirectory?: string | undefined;
  readonly username?: string | undefined;
  readonly hostname?: string | undefined;
  readonly environment?: Readonly<NodeJS.ProcessEnv> | undefined;
  readonly now?: (() => Date) | undefined;
  macosVersion(): Promise<string | undefined>;
  linuxDistribution(): Promise<LinuxDistribution | undefined>;
  inspectHostReadiness?(): Promise<readonly DoctorCheck[]>;
  inspectClientRegistrations?(
    clientIds: readonly string[],
  ): Promise<readonly ClientRegistrationStatus[]>;
  inspectSkillIdentity?(
    clientIds: readonly string[] | undefined,
  ): Promise<InstalledSkillIdentity | undefined>;
  inspectProviders?(
    providerIds: readonly DoctorProviderId[],
    clientIds: readonly string[],
  ): Promise<SupportReportProviderProbeResult>;
  close?(): Promise<string | AnalysisError | undefined>;
}

/** Discriminated outcome of support report generation. */
export type SupportReportGenerationResult =
  | {
      readonly status: "ready";
      readonly report: SupportReport;
    }
  | {
      readonly status: "needs_confirmation";
      readonly pending_approvals: readonly string[];
      readonly providers: readonly DoctorProviderId[];
      readonly remediation: string;
    };

/**
 * Generate a redacted support report from version/platform identity and ONLY
 * the explicitly requested readiness checks. Never opens analysis targets and
 * never probes analysis providers unless explicitly requested and approved.
 */
export const generateSupportReport = async (
  request: SupportReportRequest,
  host: SupportReportHost,
): Promise<SupportReportGenerationResult> => {
  const clients = uniqueSorted(request.clients ?? []);
  const providers = uniqueSorted(
    request.providers ?? [],
  ) as readonly DoctorProviderId[];
  const includeHost = request.host === true;
  const includeSkill = request.skill === true;

  const close = closeSupportHostForRunOwned(host);

  if (providers.length > 0 && request.approveProviderProbes !== true) {
    const confirmation = {
      status: "needs_confirmation" as const,
      pending_approvals: providers.map((id) => `provider_probe:${id}`),
      providers: [...providers],
      remediation:
        "Provider readiness probes require explicit approval before running. Confirm interactively or explicitly approve provider probes to include them.",
    };
    const finalized = await runOwned(async () => ok(confirmation), {
      providerId: "rea",
      operation: "support_report",
      signal: host.signal,
      fallbackResource: "support report host resources",
      ...(close === undefined ? {} : { close }),
      diagnostics: (value) => ({ support_report_outcome: value }),
    });
    const result = finalizedResult(finalized);
    if (!result.ok) throw result.error;
    return result.value;
  }

  let defect: { readonly cause: unknown } | undefined;
  const finalized = await runOwned<SupportReport>(
    async () => {
      try {
        return ok(
          await buildSupportReport(
            {
              host: includeHost,
              skill: includeSkill,
              clients,
              providers,
            },
            host,
          ),
        );
      } catch (cause: unknown) {
        if (!(cause instanceof AnalysisError)) defect = { cause };
        throw cause;
      }
    },
    {
      providerId: "rea",
      operation: "support_report",
      signal: host.signal,
      fallbackResource: "support report host resources",
      ...(close === undefined ? {} : { close }),
      partial: (report) => report,
    },
  );
  if (
    defect !== undefined &&
    finalized.kind === "failed" &&
    finalized.cleanup.kind === "released" &&
    finalized.error.secondaryFailures.length === 0
  )
    throw defect.cause;
  const result = finalizedResult(finalized);
  if (!result.ok) throw result.error;
  return { status: "ready", report: result.value };
};

const buildSupportReport = async (
  requested: {
    readonly host: boolean;
    readonly skill: boolean;
    readonly clients: readonly string[];
    readonly providers: readonly DoctorProviderId[];
  },
  host: SupportReportHost,
): Promise<SupportReport> => {
  if (host.signal?.aborted) throw cancelledBy("support_report", host.signal);

  const [
    osVersionOutcome,
    hostChecksOutcome,
    registrationsOutcome,
    skillIdentityOutcome,
    providerResultOutcome,
  ] = await Promise.allSettled([
    Promise.resolve().then(() => resolveOsVersion(host)),
    requested.host
      ? Promise.resolve().then(() => host.inspectHostReadiness?.() ?? [])
      : Promise.resolve(undefined),
    requested.clients.length > 0
      ? Promise.resolve().then(() =>
          host.inspectClientRegistrations?.(requested.clients),
        )
      : Promise.resolve(undefined),
    requested.skill
      ? Promise.resolve().then(() =>
          host.inspectSkillIdentity?.(
            requested.clients.length > 0 ? requested.clients : undefined,
          ),
        )
      : Promise.resolve(undefined),
    requested.providers.length > 0
      ? Promise.resolve().then(() =>
          host.inspectProviders?.(requested.providers, requested.clients),
        )
      : Promise.resolve(undefined),
  ]);

  const rejected: unknown[] = [
    osVersionOutcome,
    hostChecksOutcome,
    registrationsOutcome,
    skillIdentityOutcome,
    providerResultOutcome,
  ].flatMap((outcome) =>
    outcome.status === "rejected" ? [outcome.reason] : [],
  );

  const osVersion =
    osVersionOutcome.status === "fulfilled"
      ? osVersionOutcome.value
      : undefined;
  const hostChecks =
    requested.host && hostChecksOutcome.status === "fulfilled"
      ? hostChecksOutcome.value
      : undefined;
  const registrationsCompleted =
    requested.clients.length > 0 && registrationsOutcome.status === "fulfilled";
  const registrations = registrationsCompleted
    ? registrationsOutcome.value
    : undefined;
  let skillCompleted =
    requested.skill && skillIdentityOutcome.status === "fulfilled";
  const skillIdentity =
    requested.skill && skillIdentityOutcome.status === "fulfilled"
      ? skillIdentityOutcome.value
      : undefined;
  const providersCompleted =
    requested.providers.length > 0 &&
    providerResultOutcome.status === "fulfilled";
  const providerResult = providersCompleted
    ? providerResultOutcome.value
    : undefined;

  let expectedSkillToolCount: number | undefined;
  if (skillCompleted) {
    try {
      expectedSkillToolCount = (await loadDefaultCatalogIdentity()).counts
        .mcp_tools;
    } catch (cause: unknown) {
      skillCompleted = false;
      rejected.push(cause);
    }
  }

  const redactor = createRedactorForHost(host, {
    registrations,
    skillIdentity,
    providerResult,
  });

  const versions =
    host.runtime.id === "node"
      ? { node: host.runtime.version }
      : {
          node: host.runtime.nodeCompatibilityVersion,
          bun: host.runtime.version,
        };
  const versionInfo = versionReport({
    packageName: PRODUCT_IDENTITY.packageName,
    packageVersion: PRODUCT_IDENTITY.packageVersion,
    versions,
    platform: host.platform,
    architecture: host.architecture,
  });

  const checks: SupportReportCheck[] = [];
  if (hostChecks !== undefined) {
    for (const entry of hostChecks) checks.push(redactCheck(entry, redactor));
  }

  const clientReports: SupportReportClient[] = [];
  if (registrationsCompleted) {
    const detected = registrations ?? [];
    for (const clientId of requested.clients) {
      const status = detected.find(({ client }) => client === clientId);
      const projected = projectClientStatus(clientId, status, redactor);
      clientReports.push(projected.client);
      checks.push(projected.check);
    }
  }

  let skillReport: SupportReportSkill | null = null;
  if (skillCompleted && expectedSkillToolCount !== undefined) {
    const projected = projectSkillStatus(
      skillIdentity,
      expectedSkillToolCount,
      redactor,
    );
    skillReport = projected.skill;
    checks.push(projected.check);
  }

  const providerReports: SupportReportProvider[] = [];
  if (providersCompleted) {
    for (const providerId of requested.providers) {
      const projected = projectProviderStatus(
        providerId,
        providerResult,
        redactor,
      );
      providerReports.push(projected.provider);
      checks.push(...projected.requiredChecks);
    }
  }

  const anyRequested =
    requested.host ||
    requested.skill ||
    requested.clients.length > 0 ||
    requested.providers.length > 0;
  const incomplete = rejected.length > 0;
  const healthy = incomplete
    ? checks.some(({ ok }) => !ok)
      ? false
      : null
    : anyRequested
      ? checks.every(({ ok }) => ok)
      : null;

  const report = supportReportSchema.parse({
    schema_version: SUPPORT_REPORT_SCHEMA_VERSION,
    generated_at: (host.now?.() ?? new Date()).toISOString(),
    rea: {
      name: versionInfo.name,
      version: versionInfo.version,
      expected_skill_version: PRODUCT_IDENTITY.skillVersion,
      sdk: { ...SDK_IDENTITY },
    },
    runtime: versionInfo.runtime,
    supported_runtime: versionInfo.supported_runtime,
    platform: {
      os: versionInfo.platform,
      architecture: versionInfo.architecture,
      os_version:
        osVersion === undefined ? null : redactor.redactText(osVersion),
    },
    requested_checks: {
      host: requested.host,
      skill: requested.skill,
      clients: [...requested.clients],
      providers: [...requested.providers],
    },
    readiness: {
      healthy,
      checks,
      providers: providerReports,
      clients: clientReports,
      skill: skillReport,
    },
    redaction: {
      mode: "allowlist_and_redaction",
      excluded_by_default: [...SUPPORT_REPORT_EXCLUDED_BY_DEFAULT],
      limitations: SUPPORT_REPORT_REDACTION_LIMITATIONS,
    },
  });

  if (incomplete) {
    const hasCompletedChecks =
      checks.length > 0 ||
      clientReports.length > 0 ||
      providerReports.length > 0 ||
      skillReport !== null;
    throw composeProbeFailure(rejected, report, hasCompletedChecks);
  }

  return report;
};

const composeProbeFailure = (
  rejected: readonly unknown[],
  partialReport: SupportReport,
  hasCompletedChecks: boolean,
): unknown => {
  const physical = rejected.find(
    (cause) => !(cause instanceof AnalysisCancelledError),
  );
  const withCleanup = rejected.find(
    (cause) => cause instanceof AnalysisError && cause.cleanupIncomplete,
  );
  const primaryCause = physical ?? withCleanup ?? rejected[0];
  const secondaryCauses = rejected.filter((cause) => cause !== primaryCause);

  if (
    !(primaryCause instanceof AnalysisError) &&
    !hasCompletedChecks &&
    !secondaryCauses.some(
      (cause) => cause instanceof AnalysisError && cause.cleanupIncomplete,
    )
  ) {
    return primaryCause;
  }

  let failure: AnalysisError =
    primaryCause instanceof AnalysisError
      ? primaryCause
      : new ProviderAdapterError("rea", "support_report", {
          cause: primaryCause,
        });
  failure.retainPartialObservation(partialReport);

  for (const secondary of secondaryCauses) {
    if (secondary instanceof AnalysisError) {
      if (secondary.cleanupIncomplete) {
        failure = analysisErrorWithCleanupDependencies(
          failure,
          secondary,
          "support_report",
        );
      } else {
        failure.retainSecondaryFailure(secondary);
      }
    }
  }
  return failure;
};

const createRedactorForHost = (
  host: SupportReportHost,
  observations?: {
    readonly registrations?: readonly ClientRegistrationStatus[] | undefined;
    readonly skillIdentity?: InstalledSkillIdentity | undefined;
    readonly providerResult?: SupportReportProviderProbeResult | undefined;
  },
): SupportReportRedactor => {
  const additionalEnvironments: Readonly<NodeJS.ProcessEnv>[] = [];
  const additionalPaths: string[] = [];

  const providerResult = observations?.providerResult;
  if (providerResult?.providerEnvironment !== undefined)
    additionalEnvironments.push(providerResult.providerEnvironment);
  if (providerResult?.hopperPath !== undefined)
    additionalPaths.push(providerResult.hopperPath);
  if (providerResult?.configuredHopperPath !== undefined)
    additionalPaths.push(providerResult.configuredHopperPath);
  for (const knownPath of providerResult?.knownPaths ?? [])
    additionalPaths.push(knownPath);
  for (const entry of [
    ...(providerResult?.checks ?? []),
    ...(providerResult?.desktopBuildChecks ?? []),
  ]) {
    if (typeof entry.details?.path === "string")
      additionalPaths.push(entry.details.path);
  }

  for (const inspection of providerResult?.providerInspections ?? []) {
    if (Object.keys(inspection.registrationEnvironment).length > 0)
      additionalEnvironments.push(inspection.registrationEnvironment);
    if (inspection.providerSettings !== undefined) {
      const settingsEnv: Record<string, string> = {};
      for (const [key, setting] of Object.entries(
        inspection.providerSettings,
      )) {
        if (setting !== undefined) settingsEnv[key] = setting.value;
      }
      if (Object.keys(settingsEnv).length > 0)
        additionalEnvironments.push(settingsEnv);
    }
  }

  for (const registration of observations?.registrations ?? []) {
    if (registration.config_path !== undefined)
      additionalPaths.push(registration.config_path);
    for (const token of registration.command ?? []) {
      if (token.includes("/") || token.includes("\\"))
        additionalPaths.push(token);
    }
  }

  for (const issue of observations?.skillIdentity?.issues ?? []) {
    additionalPaths.push(issue.path);
  }

  return createSupportReportRedactor(
    collectSupportReportRedactionContext({
      homeDirectory: host.homeDirectory,
      currentWorkingDirectory: host.currentWorkingDirectory,
      temporaryDirectory: host.temporaryDirectory,
      username: host.username,
      hostname: host.hostname,
      environment: host.environment,
      additionalEnvironments,
      additionalPaths,
    }),
  );
};

const resolveOsVersion = async (
  host: SupportReportHost,
): Promise<string | undefined> => {
  if (host.platform === "darwin") return host.macosVersion();
  if (host.platform === "linux") {
    const distribution = await host.linuxDistribution();
    return distribution === undefined
      ? undefined
      : `${distribution.id} ${distribution.versionId ?? "unknown"}`;
  }
  return undefined;
};

const redactCheck = (
  entry: DoctorCheck,
  redactor: SupportReportRedactor,
): SupportReportCheck => {
  const details = redactor.redactDetails(entry.details);
  const detail =
    entry.detail === undefined ? undefined : redactor.redactText(entry.detail);
  const remediation =
    entry.remediation === undefined
      ? undefined
      : redactor.redactText(entry.remediation);
  return {
    name: entry.name,
    ok: entry.ok,
    classification: entry.classification,
    ...(detail === undefined ? {} : { detail }),
    ...(remediation === undefined ? {} : { remediation }),
    ...(details === undefined ? {} : { details }),
  };
};

const projectClientStatus = (
  clientId: string,
  status: ClientRegistrationStatus | undefined,
  redactor: SupportReportRedactor,
): {
  readonly client: SupportReportClient;
  readonly check: SupportReportCheck;
} => {
  if (status === undefined) {
    const manual = manualRegistrationRemediation(clientId);
    const detail =
      manual === undefined
        ? `Requested client ${clientId} was not detected.`
        : `${clientId} is not registered through a local configuration file.`;
    const remediation = redactor.redactText(
      manual ??
        `Install or select ${clientId}, then run rea setup --client ${clientId}.`,
    );
    return {
      client: {
        client: clientId,
        state: manual === undefined ? "missing" : "manual",
        remediation,
      },
      check: {
        name: `registration:${clientId}`,
        ok: false,
        classification: "config_drift",
        detail,
        remediation,
      },
    };
  }
  const aligned = status.state === "aligned";
  const remediation =
    aligned || status.remediation === undefined
      ? undefined
      : redactor.redactText(status.remediation);
  return {
    client: {
      client: status.client,
      state: status.state,
      ...(status.scope === undefined ? {} : { scope: status.scope }),
      ...(remediation === undefined ? {} : { remediation }),
    },
    check: {
      name: `registration:${status.client}`,
      ok: aligned,
      classification: aligned
        ? "healthy"
        : status.state === "unknown"
          ? "unknown"
          : "config_drift",
      // Deliberately omit config_path; only state and scope are retained.
      detail: `Registration state is ${status.state}.`,
      ...(status.scope === undefined
        ? {}
        : { details: { scope: status.scope } }),
      ...(remediation === undefined ? {} : { remediation }),
    },
  };
};

const projectSkillStatus = (
  identity: InstalledSkillIdentity | undefined,
  expectedToolCount: number,
  redactor: SupportReportRedactor,
): {
  readonly skill: SupportReportSkill;
  readonly check: SupportReportCheck;
} => {
  const state = classifyInstalledSkillState(identity, expectedToolCount);
  const aligned = state === "aligned";
  const issueKinds =
    identity?.issues === undefined || identity.issues.length === 0
      ? undefined
      : uniqueSorted(identity.issues.map(({ kind }) => kind));
  const rawRemediation = aligned
    ? null
    : state === "unmanaged"
      ? "Use regular skill directories or configure clients without installing the bundled skill."
      : state === "unknown"
        ? "Verify access to the selected skill files before retrying."
        : "Run rea setup to update the installed REA skill.";
  const remediation =
    rawRemediation === null ? null : redactor.redactText(rawRemediation);
  return {
    skill: {
      state,
      installed_version:
        identity?.version == null
          ? null
          : redactor.redactText(identity.version),
      installed_tool_count: identity?.toolCount ?? null,
      ...(issueKinds === undefined ? {} : { issue_kinds: [...issueKinds] }),
      remediation,
    },
    check: {
      name: "skill:identity",
      ok: aligned,
      classification: aligned
        ? "healthy"
        : state === "unknown"
          ? "unknown"
          : "config_drift",
      detail: `Installed REA skill identity is ${state}.`,
      ...(remediation === null ? {} : { remediation }),
    },
  };
};

const checksAvailability = (
  checks: readonly SupportReportCheck[],
  extraReady = true,
): boolean | null => {
  if (checks.length === 0) return null;
  if (checks.every(({ ok }) => ok)) return extraReady;
  return checks.some(
    ({ ok, classification }) => !ok && classification !== "unknown",
  )
    ? false
    : null;
};

const projectProviderStatus = (
  providerId: DoctorProviderId,
  probeResult: SupportReportProviderProbeResult | undefined,
  redactor: SupportReportRedactor,
): {
  readonly provider: SupportReportProvider;
  readonly requiredChecks: readonly SupportReportCheck[];
} => {
  if (providerId === "hopper") {
    const hopperChecks = (probeResult?.checks ?? [])
      .filter(({ name }) => name.startsWith("hopper"))
      .map((entry) =>
        entry.name === "hopper" && entry.ok
          ? redactCheck(
              { ...entry, detail: "Hopper launcher detected." },
              redactor,
            )
          : redactCheck(entry, redactor),
      );
    const versionEntry = hopperChecks.find(
      ({ name }) => name === "hopper-version",
    );
    const reportedVersion = versionEntry?.details?.reported_release_version;
    const hopperCheckUnknown = hopperChecks.some(
      ({ name, ok, classification }) =>
        name === "hopper" && !ok && classification === "unknown",
    );
    const available =
      hopperChecks.length === 0
        ? false
        : checksAvailability(
            hopperChecks,
            probeResult?.hopperPath !== undefined,
          );
    const checks =
      hopperChecks.length > 0
        ? hopperChecks
        : [
            {
              name: "provider:hopper",
              ok: false,
              classification: "missing_analysis_engine" as const,
              detail: "Requested provider hopper is unavailable.",
              remediation: "Configure the hopper provider, then retry.",
            },
          ];
    return {
      provider: {
        id: "hopper",
        configured: hopperCheckUnknown
          ? null
          : probeResult?.configuredHopperPath !== undefined,
        available,
        version: typeof reportedVersion === "string" ? reportedVersion : null,
        checks,
      },
      requiredChecks: checks,
    };
  }

  if (providerId === DESKTOP_BUILD_PROVIDER_ID) {
    const rawDesktop = (probeResult?.desktopBuildChecks ?? []).filter(
      ({ name }) => isDesktopBuildCheck(name),
    );
    const checks =
      rawDesktop.length > 0
        ? rawDesktop.map((entry) => redactCheck(entry, redactor))
        : [
            {
              name: `provider:${DESKTOP_BUILD_PROVIDER_ID}`,
              ok: false,
              classification: "unknown" as const,
              detail: "This host does not check desktop build readiness.",
            },
          ];
    const required = checks.filter(
      ({ name }) => !isDesktopBuildInformationalCheck(name),
    );
    return {
      provider: {
        id: DESKTOP_BUILD_PROVIDER_ID,
        configured: null,
        available: checksAvailability(required),
        version: null,
        checks,
      },
      requiredChecks: required.length > 0 ? required : checks,
    };
  }

  const inspection = probeResult?.providerInspections?.find(
    ({ id }) => id === providerId,
  );
  const rawChecks = (probeResult?.checks ?? []).filter(
    ({ name }) => name === providerId || name.startsWith(`${providerId}-`),
  );
  const checks =
    rawChecks.length > 0
      ? rawChecks.map((entry) => redactCheck(entry, redactor))
      : [
          {
            name: `provider:${providerId}`,
            ok: false,
            classification: "missing_analysis_engine" as const,
            detail: `Requested provider ${providerId} is unavailable.`,
            remediation: `Configure the ${providerId} provider, then retry.`,
          },
        ];
  return {
    provider: {
      id: providerId,
      configured: inspection?.configured ?? null,
      available: inspection?.available ?? null,
      version:
        inspection?.providerVersion === undefined ||
        inspection.providerVersion === null
          ? null
          : redactor.redactText(inspection.providerVersion),
      checks,
    },
    requiredChecks: checks,
  };
};

const closeSupportHostForRunOwned = (
  host: SupportReportHost,
): (() => Promise<void>) | undefined =>
  host.close === undefined
    ? undefined
    : async () => {
        const cleanup = await host.close!();
        if (cleanup instanceof AnalysisError) throw cleanup;
        if (typeof cleanup === "string")
          throw new ProviderCleanupError(
            "rea",
            ["support report host resources"],
            { reason: cleanup },
            { operation: "support_report" },
          );
      };

const safeCurrentUsername = (): string | undefined => {
  try {
    return userInfo().username;
  } catch {
    return undefined;
  }
};

const safeHostname = (): string | undefined => {
  try {
    return osHostname();
  } catch {
    return undefined;
  }
};

/** Adapt a scoped read-only `DoctorHost` for `generateSupportReport`. */
export const createSupportReportHostFromDoctorHost = (
  doctorHost: DoctorHost,
  options: {
    readonly environment?: Readonly<NodeJS.ProcessEnv> | undefined;
    readonly currentWorkingDirectory?: string | undefined;
    readonly temporaryDirectory?: string | undefined;
    readonly username?: string | undefined;
    readonly hostname?: string | undefined;
    readonly now?: (() => Date) | undefined;
  } = {},
): SupportReportHost => ({
  signal: doctorHost.signal,
  platform: doctorHost.platform,
  architecture: doctorHost.architecture,
  runtime: doctorHost.runtime,
  homeDirectory: doctorHost.homeDirectory,
  currentWorkingDirectory: options.currentWorkingDirectory ?? process.cwd(),
  temporaryDirectory: options.temporaryDirectory ?? tmpdir(),
  username: options.username ?? safeCurrentUsername(),
  hostname: options.hostname ?? safeHostname(),
  environment: options.environment,
  now: options.now,
  macosVersion: () => doctorHost.macosVersion(),
  linuxDistribution: () => doctorHost.linuxDistribution(),
  inspectHostReadiness: async () => {
    const resolvedHost = await hostCheck(doctorHost);
    return [
      nodeCheck(doctorHost),
      resolvedHost,
      ...runtimeConfigurationChecks(doctorHost),
    ];
  },
  inspectClientRegistrations: (clientIds) =>
    Promise.resolve(doctorHost.clientRegistrations?.(clientIds) ?? []),
  inspectSkillIdentity: (clientIds) =>
    Promise.resolve(doctorHost.installedSkillIdentity?.(clientIds)),
  inspectProviders: async (providerIds, clientIds) => {
    const wantsDesktop = providerIds.includes(DESKTOP_BUILD_PROVIDER_ID);
    const [diagnostics, desktopFacts, desktopSkill] = await settleConcurrent([
      collectRequestedProviderDiagnostics(doctorHost, providerIds, clientIds),
      wantsDesktop && doctorHost.desktopBuildFacts !== undefined
        ? doctorHost.desktopBuildFacts(clientIds)
        : Promise.resolve(undefined),
      wantsDesktop
        ? Promise.resolve(
            doctorHost.installedSkillIdentity?.(
              clientIds.length > 0 ? clientIds : undefined,
            ),
          )
        : Promise.resolve(undefined),
    ]);
    let desktopChecks: readonly DoctorCheck[] | undefined;
    if (wantsDesktop && desktopFacts !== undefined) {
      const catalog = await loadDefaultCatalogIdentity();
      const skillState = classifyInstalledSkillState(
        desktopSkill,
        catalog.counts.mcp_tools,
      );
      desktopChecks = desktopBuildChecks(desktopFacts, {
        host: doctorHost,
        clients: clientIds,
        skill: {
          state: skillState,
          remediation:
            skillState === "aligned"
              ? null
              : "Run rea setup to update the installed REA skill.",
        },
      });
    }
    const knownPaths = desktopBuildKnownPaths(desktopFacts);
    return {
      checks: diagnostics.checks,
      hopperPath: diagnostics.hopperPath,
      configuredHopperPath: diagnostics.configuredHopperPath,
      providerInspections: diagnostics.providerInspections,
      providerEnvironment: diagnostics.providerEnvironment,
      ...(knownPaths.length === 0 ? {} : { knownPaths }),
      ...(desktopChecks === undefined
        ? {}
        : { desktopBuildChecks: desktopChecks }),
    };
  },
  ...(doctorHost.close === undefined ? {} : { close: doctorHost.close }),
});

const desktopBuildKnownPaths = (
  facts: DesktopBuildFacts | undefined,
): readonly string[] => {
  if (facts === undefined) return [];
  const paths: string[] = [];
  const add = (candidate: string | null | undefined, requireSlash = false) => {
    if (candidate === undefined || candidate === null || candidate.length < 2)
      return;
    if (requireSlash && !candidate.includes("/") && !candidate.includes("\\"))
      return;
    paths.push(candidate);
  };
  if (facts.docker.status === "found") add(facts.docker.path);
  else if (facts.docker.status === "invalid") add(facts.docker.value, true);
  if (facts.daemon.status === "reachable") add(facts.daemon.rootDirectory);
  add(facts.disk.path);
  if (facts.agentEnv.status === "found") add(facts.agentEnv.path);
  else if (facts.agentEnv.status === "invalid") add(facts.agentEnv.value, true);
  add(facts.archive.path);
  add(facts.solveEndpoint, true);
  return paths;
};
