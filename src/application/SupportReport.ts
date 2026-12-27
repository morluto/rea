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
import {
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
    if (cleanup !== undefined)
      throw typeof cleanup === "string" ? new Error(cleanup) : cleanup;
    host.signal?.throwIfAborted();
    return report;
  } catch (cause: unknown) {
    const message =
      "REA could not finish the support report. Run the requested checks with rea doctor locally before retrying.";
    const failure = new ConfigurationError(message, {
      userMessage: message,
      cause,
    });
    if (cause instanceof AnalysisError && cause.cleanupIncomplete)
      throw withProjectedCleanupResources(failure, cause, {
        cleanupResources: ["support-report"],
      });
    host.signal?.throwIfAborted();
    throw failure;
  }
};

const collectProviders = async (
  host: DoctorHost,
  scope: Scope,
): Promise<SupportReportInput["providers"]> => {
  const providers = scope.providers.filter(
    (id) => id !== DESKTOP_BUILD_PROVIDER_ID,
  );
  const results: SupportReportInput["providers"][number][] = [];
  if (providers.length > 0) {
    const { inspections, hopper } = await collectSelectedProviderDiagnostics(
      host,
      scope.clients,
      providers,
    );
    results.push(...inspections);
    if (hopper !== undefined) {
      results.push({
        id: "hopper",
        available: checkedAvailability(hopper.found, hopper.checks),
        providerVersion: hopper.providerVersion,
        checks: hopper.checks,
      });
    }
  }
  if (scope.providers.includes(DESKTOP_BUILD_PROVIDER_ID)) {
    const checks = await selectedDesktopBuildChecks(host, scope);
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
      : ((await host.clientRegistrations?.(requestedChecks.clients)) ?? []);
  const providers = await collectProviders(host, requestedChecks);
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
