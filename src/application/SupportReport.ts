import { release } from "node:os";
import { loadDefaultCatalogIdentity } from "../contracts/catalog/defaultCatalogIdentity.js";
import { DESKTOP_BUILD_PROVIDER_ID } from "../domain/doctorProviderIds.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { withProjectedCleanupResources } from "../domain/analysisErrorCleanup.js";
import {
  buildSupportReport,
  type SupportReportInput,
  type SupportRedaction,
} from "../domain/supportReport.js";
import { PRODUCT_IDENTITY, SDK_IDENTITY } from "../identity.js";
import type { DoctorCheck } from "../ports/DoctorProviderInspection.js";
import {
  doctorCleanupError,
  skillIdentityState,
  withOwnedDoctorHost,
  type DoctorHost,
} from "./Doctor.js";
import { collectSelectedProviderDiagnostics } from "./DoctorDiagnostics.js";
import { checkedAvailability } from "./DoctorScope.js";
import {
  isDesktopBuildInformationalCheck,
  selectedDesktopBuildChecks,
} from "./DesktopBuildDoctor.js";

type Scope = SupportReportInput["requestedChecks"];

export const collectSupportReportOwned = async (
  host: DoctorHost,
  scope: Scope,
  environment: Readonly<NodeJS.ProcessEnv>,
) => {
  try {
    const { report, cleanup } = await withOwnedDoctorHost(host, () =>
      collectSupportReport(host, scope, { environment }),
    );
    if (cleanup !== undefined) throw doctorCleanupError(cleanup);
    host.signal?.throwIfAborted();
    return report;
  } catch (cause: unknown) {
    const message =
      "REA could not finish the support report. Run the requested checks with rea doctor locally before retrying.";
    const failure = new ConfigurationError(message, {
      userMessage: message,
      cause,
    });
    const owner = (
      cause instanceof AggregateError ? cause.errors : [cause]
    ).find(
      (error: unknown): error is AnalysisError =>
        error instanceof AnalysisError && error.cleanupIncomplete,
    );
    if (owner !== undefined)
      throw withProjectedCleanupResources(failure, owner, {
        cleanupResources: ["support-report"],
      });
    host.signal?.throwIfAborted();
    throw failure;
  }
};

const collectProviders = async (
  host: DoctorHost,
  scope: Scope,
  skill?: {
    readonly state: "aligned" | "stale" | "missing" | "unmanaged" | "unknown";
    readonly remediation: null;
  },
): Promise<SupportReportInput["providers"]> => {
  const providers = scope.providers.filter(
    (id) => id !== DESKTOP_BUILD_PROVIDER_ID,
  );
  const results: SupportReportInput["providers"][number][] = [];
  if (providers.length > 0) {
    const { inspections, hopper, unavailableProviders } =
      await collectSelectedProviderDiagnostics(host, scope.clients, providers);
    const addProvider = (
      id: string,
      available: boolean | null,
      providerVersion: string | null,
      checks: Pick<DoctorCheck, "name" | "ok" | "classification">[],
    ) => {
      const rejected = unavailableProviders?.has(id);
      if (
        rejected &&
        !checks.some(
          (check) =>
            !check.ok &&
            check.classification === "config_drift" &&
            (check.name === "configuration" ||
              check.name === "hopper-startup-timeout" ||
              check.name === "registration"),
        )
      )
        checks.push({
          name: "configuration",
          ok: false,
          classification: "config_drift",
        });
      results.push({
        id,
        available: rejected ? false : checkedAvailability(available, checks),
        providerVersion,
        checks,
      });
    };
    for (const { id, available, providerVersion, checks } of inspections)
      addProvider(id, available, providerVersion, [...checks]);
    if (hopper !== undefined) {
      const checks = [...hopper.checks];
      if (
        !hopper.hostCheck.ok &&
        !checks.some((check) => check.name === "platform" && !check.ok)
      )
        checks.push({
          name: "platform",
          ok: false,
          classification: hopper.hostCheck.classification,
        });
      addProvider("hopper", hopper.found, hopper.providerVersion, checks);
    }
  }
  if (scope.providers.includes(DESKTOP_BUILD_PROVIDER_ID)) {
    const checks = await selectedDesktopBuildChecks(host, scope, skill);
    results.push({
      id: DESKTOP_BUILD_PROVIDER_ID,
      available: checkedAvailability(
        checks.length === 0 ? null : true,
        checks.filter(({ name }) => !isDesktopBuildInformationalCheck(name)),
      ),
      checks,
    });
  }
  return results;
};

export const collectSupportReport = async (
  host: DoctorHost,
  scope: Scope,
  options: SupportRedaction & {
    readonly generatedAt?: string;
    readonly osRelease?: string;
  } = {},
) => {
  host.signal?.throwIfAborted();
  const requestedChecks = {
    clients: [...new Set(scope.clients)],
    providers: [...new Set(scope.providers)],
    skill: scope.skill,
  };
  const clients =
    requestedChecks.clients.length === 0
      ? []
      : ((await host.clientRegistrations?.({
          only: requestedChecks.clients,
        })) ?? []);
  const skillState =
    scope.skill && host.installedSkillIdentity !== undefined
      ? skillIdentityState(
          await host.installedSkillIdentity(
            requestedChecks.clients.length > 0
              ? requestedChecks.clients
              : undefined,
          ),
          (await loadDefaultCatalogIdentity()).counts.mcp_tools,
        )
      : "unknown";
  const providers = await collectProviders(
    host,
    requestedChecks,
    scope.skill ? { state: skillState, remediation: null } : undefined,
  );
  host.signal?.throwIfAborted();
  return buildSupportReport({
    ...options,
    homeDirectory: options.homeDirectory ?? host.homeDirectory,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    rea: { version: PRODUCT_IDENTITY.packageVersion, sdk: SDK_IDENTITY },
    runtime: {
      name: host.runtime.id,
      version: host.runtime.version,
      platform: host.platform,
      arch: host.architecture,
      os_release: options.osRelease ?? release(),
    },
    requestedChecks,
    clients,
    providers,
    skillState,
  });
};
