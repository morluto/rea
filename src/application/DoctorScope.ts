import { NATIVE_ANALYSIS_PROVIDER_IDS } from "../domain/providerSelection.js";
import { uniqueSorted } from "../domain/canonicalOrdering.js";
import type { DoctorDiagnostics } from "./DoctorDiagnostics.js";
import { blocksProcessStart } from "../config/processStart.js";
import { doctorShellArgument } from "./DoctorShellArgument.js";
import type { ClientRegistrationStatus } from "./ClientRegistrationStatus.js";
import { manualRegistrationRemediation } from "./SupportedClients.js";
import { isDesktopBuildInformationalCheck } from "./DesktopBuildDoctor.js";
import {
  DESKTOP_BUILD_PROVIDER_ID,
  isDesktopBuildCheck,
} from "../domain/doctorProviderIds.js";
import type { DoctorScope, DoctorSkillState } from "./Doctor.js";
import type {
  DoctorCheck,
  DoctorProviderInspection,
} from "../ports/DoctorProviderInspection.js";

export interface DoctorScopeReport {
  readonly mode: "audit-wide" | "explicit";
  readonly clients: readonly string[];
  readonly skill_clients?: readonly string[];
  readonly providers: readonly string[];
  readonly skill: boolean;
  readonly target: string | null;
}

export interface DoctorProviderSummary {
  readonly availableProviders: readonly string[];
  readonly native_analysis: {
    readonly status: "available" | "unavailable" | "unknown" | "blocked";
    readonly blocking_checks: readonly string[];
    readonly available_providers: readonly string[];
    readonly unknown_providers: readonly string[];
    readonly target_support: "not_checked";
  };
}

const isRuntimeConfigurationCheck = (check: DoctorCheck): boolean =>
  check.name.startsWith("runtime-configuration:") ||
  check.name === "hopper-startup-timeout";

const checkedAvailability = (
  available: boolean | null,
  checks: readonly Pick<DoctorCheck, "ok" | "classification">[],
): boolean | null => {
  if (
    available === null ||
    checks.some((check) => !check.ok && check.classification === "unknown")
  )
    return null;
  return available && checks.every((check) => check.ok);
};

export const doctorProviderSummary = ({
  checks,
  hopperPath,
  providerInspections: inspections,
  nativeConfiguration,
}: DoctorDiagnostics): DoctorProviderSummary => {
  const availability = new Map<string, boolean | null>();
  availability.set(
    "hopper",
    checkedAvailability(
      hopperPath !== undefined,
      checks.filter((check) => isHopperCheck(check.name)),
    ),
  );
  for (const inspection of inspections ?? [])
    availability.set(
      inspection.id,
      checkedAvailability(inspection.available, inspection.checks),
    );
  for (const id of nativeConfiguration?.unavailableProviders ?? [])
    availability.set(id, false);
  const availableProviders = Array.from(availability).flatMap(([id, ready]) =>
    ready === true ? [id] : [],
  );
  const native = availableProviders.filter((id) =>
    NATIVE_ANALYSIS_PROVIDER_IDS.has(id),
  );
  const startupFailures = checks
    .filter((check) => {
      if (check.ok) return false;
      if (check.name === "node") return true;
      const setting = check.details?.setting;
      return (
        typeof setting === "string" &&
        nativeConfiguration?.rejectedSettings?.has(setting)
      );
    })
    .map((check) => check.name);
  const hostFailed = checks.some((check) => check.name === "host" && !check.ok);
  const eligible = hostFailed ? native.filter((id) => id !== "hopper") : native;
  if (eligible.length === 0 && native.length > 0) startupFailures.push("host");
  const unknown = Array.from(NATIVE_ANALYSIS_PROVIDER_IDS).filter(
    (id) => !availability.has(id) || availability.get(id) === null,
  );
  return {
    availableProviders,
    native_analysis: {
      status:
        startupFailures.length > 0
          ? "blocked"
          : eligible.length > 0
            ? "available"
            : unknown.length > 0
              ? "unknown"
              : "unavailable",
      available_providers: startupFailures.length === 0 ? eligible : [],
      blocking_checks: startupFailures,
      unknown_providers: unknown,
      target_support: "not_checked",
    },
  };
};

export interface DoctorProviderState {
  readonly summary: DoctorProviderSummary;
  readonly hopperAvailable: boolean;
  readonly hopperConfigured: boolean;
  readonly hopperDiscovered?: boolean;
  readonly providerInspections: readonly DoctorProviderInspection[] | undefined;
}

interface DoctorScopeInput {
  readonly checks: readonly DoctorCheck[];
  readonly registrations: readonly ClientRegistrationStatus[];
  readonly skillState: DoctorSkillState;
  readonly providers: DoctorProviderState;
  readonly scope: DoctorScopeReport;
}

export interface DoctorConfiguredScopeReport {
  readonly clients: readonly string[];
  readonly providers: readonly string[];
  readonly skill: boolean;
  readonly healthy: boolean;
  readonly argv: readonly string[];
  readonly command: string;
  readonly failing_checks: readonly DoctorCheck[];
}

export interface DoctorConfiguredSelection {
  readonly clients: readonly string[];
  readonly providers: readonly string[];
}

export const selectConfiguredDoctorScope = (
  clients: readonly string[],
  providers: DoctorProviderState,
): DoctorConfiguredSelection | undefined => {
  const selectedProviders = uniqueSorted([
    ...(providers.providerInspections ?? [])
      .filter(({ configured }) => configured)
      .map(({ id }) => id),
    ...(providers.hopperConfigured || providers.hopperDiscovered === true
      ? ["hopper"]
      : []),
  ]);
  return clients.length === 0 && selectedProviders.length === 0
    ? undefined
    : { clients: uniqueSorted(clients), providers: selectedProviders };
};

export const doctorScopeArguments = ({
  clients,
  providers,
  skill,
  target,
}: Pick<
  DoctorScopeReport,
  "clients" | "providers" | "skill" | "target"
>): readonly string[] => [
  ...clients.flatMap((client) => ["--client", client]),
  ...providers.flatMap((provider) => ["--provider", provider]),
  ...(skill ? ["--skill"] : []),
  ...(target === null ? [] : [`--target=${target}`]),
];

export const configuredDoctorScope = (
  input: Omit<DoctorScopeInput, "scope"> & {
    readonly selection: DoctorConfiguredSelection;
    readonly target: string | null;
    readonly skillInstalled: boolean;
    readonly platform: NodeJS.Platform;
    readonly launcher: readonly string[];
  },
): DoctorConfiguredScopeReport => {
  const { clients, providers } = input.selection;
  const skill = input.skillInstalled;
  const judged = scopeDoctorChecks({
    ...input,
    scope: {
      mode: "explicit",
      clients,
      providers,
      skill,
      target: input.target,
    },
  });
  const argv = [
    ...input.launcher,
    "doctor",
    ...doctorScopeArguments({
      clients,
      providers,
      skill,
      target: input.target,
    }),
  ];
  return {
    clients,
    providers,
    skill,
    healthy: judged.healthy,
    argv,
    command: argv
      .map((argument) => doctorShellArgument(argument, input.platform))
      .join(" "),
    failing_checks: judged.scopeChecks.filter(({ ok }) => !ok),
  };
};

export const normalizeDoctorScope = (
  requested: DoctorScope | undefined,
  target: string | undefined,
): DoctorScopeReport => ({
  mode: requested === undefined ? "audit-wide" : "explicit",
  clients: uniqueSorted(requested?.clients ?? []),
  ...(requested?.skillClients === undefined
    ? {}
    : { skill_clients: uniqueSorted(requested.skillClients) }),
  providers: uniqueSorted(requested?.providers ?? []),
  skill: requested?.skill === true,
  target: target ?? null,
});

export const doctorHealthy = (
  checks: readonly DoctorCheck[],
  providers: DoctorProviderState,
): boolean => {
  const { providerInspections } = providers;
  const requiredChecksPass = checks.every(({ name, ok }) => {
    if (isDesktopBuildCheck(name) || ok) return true;
    if (
      providerInspections === undefined ||
      name === "hopper-startup-timeout" ||
      !isProviderCheck(name, providerInspections)
    )
      return false;
    if (isHopperCheck(name)) return !providers.hopperConfigured;
    return !providerInspections.some(
      ({ id, configured }) => configured && doctorProviderCheckName(id, name),
    );
  });
  return (
    requiredChecksPass &&
    (providerInspections === undefined ||
      providers.hopperAvailable ||
      providerInspections.some(({ available }) => available))
  );
};

export const scopeDoctorChecks = (
  input: DoctorScopeInput,
): {
  readonly healthy: boolean;
  readonly scopeChecks: readonly DoctorCheck[];
  readonly informationalChecks: readonly DoctorCheck[];
} => {
  const providerChecks = input.checks.filter((candidate) =>
    isProviderCheck(candidate.name, input.providers.providerInspections),
  );
  const coreChecks = input.checks.filter(
    ({ name }) =>
      name === "node" || (input.scope.target !== null && name === "target"),
  );
  const clientChecks = input.scope.clients.map((client) => {
    const status = input.registrations.find(
      (candidate) => candidate.client === client,
    );
    return status === undefined
      ? undetectedRegistrationCheck(client)
      : clientRegistrationCheck(status);
  });
  const environmentChecks = input.checks.filter((check) =>
    registrationEnvironmentInScope(check, input.scope),
  );
  const skillChecks = input.scope.skill
    ? [selectedSkillCheck(input.skillState, input.checks)]
    : [];
  const selectedProviderChecks = input.scope.providers.flatMap((providerId) =>
    providerId === DESKTOP_BUILD_PROVIDER_ID
      ? requiredDesktopBuildChecks(input.checks)
      : selectedProviderChecksFor(providerId, providerChecks, input.providers),
  );
  const hopperHostChecks = input.scope.providers.includes("hopper")
    ? input.checks.filter(({ name }) => name === "host")
    : [];
  const blocksProcess = (check: DoctorCheck): boolean => {
    const setting = check.details?.setting;
    return (
      check.name.startsWith("runtime-configuration:") &&
      typeof setting === "string" &&
      blocksProcessStart(setting)
    );
  };
  const exercisesMcpStartup =
    input.scope.clients.length > 0 || input.scope.providers.length > 0;
  const startupChecks = (
    exercisesMcpStartup
      ? input.checks.filter(isRuntimeConfigurationCheck)
      : input.checks.filter(blocksProcess)
  ).filter(
    (check) =>
      check.name !== "hopper-startup-timeout" ||
      !input.scope.providers.includes("hopper"),
  );
  const scopeChecks = [
    ...coreChecks,
    ...startupChecks,
    ...hopperHostChecks,
    ...selectedProviderChecks,
    ...clientChecks,
    ...environmentChecks,
    ...skillChecks,
  ];
  const selectedNames = new Set(scopeChecks.map(({ name }) => name));
  return {
    healthy:
      coreChecks.every(({ ok }) => ok) &&
      startupChecks.every(({ ok }) => ok) &&
      hopperHostChecks.every(({ ok }) => ok) &&
      clientChecks.every(({ ok }) => ok) &&
      skillChecks.every(({ ok }) => ok) &&
      selectedProviderChecks.every(({ ok }) => ok),
    scopeChecks,
    informationalChecks: input.checks.filter(
      ({ name }) => !selectedNames.has(name),
    ),
  };
};

const registrationEnvironmentInScope = (
  { name, details }: DoctorCheck,
  scope: DoctorScopeReport,
): boolean => {
  const [family, client] = name.split(":");
  if (family !== "registration_environment" || client === undefined)
    return false;
  const providers = details?.providers;
  return (
    scope.clients.includes(client) ||
    (Array.isArray(providers) &&
      scope.providers.some((provider) => providers.includes(provider)))
  );
};

const isHopperCheck = (name: string): boolean => name.startsWith("hopper");

const isProviderCheck = (
  name: string,
  inspections: readonly DoctorProviderInspection[] | undefined,
): boolean =>
  isHopperCheck(name) ||
  inspections?.some(({ id }) => doctorProviderCheckName(id, name)) === true;

const selectedProviderChecksFor = (
  providerId: string,
  checks: readonly DoctorCheck[],
  providers: DoctorProviderState,
): readonly DoctorCheck[] => {
  const selected = checks.filter(({ name }) =>
    providerId === "hopper"
      ? isHopperCheck(name)
      : doctorProviderCheckName(providerId, name),
  );
  const available =
    providerId === "hopper"
      ? providers.hopperAvailable
      : providers.providerInspections?.find(({ id }) => id === providerId)
          ?.available === true;
  if (available || selected.some(({ ok }) => !ok)) return selected;
  return [
    ...selected,
    {
      name: `provider:${providerId}`,
      ok: false,
      classification: "missing_analysis_engine",
      detail: `Requested provider ${providerId} is unavailable.`,
      remediation: `Configure the ${providerId} provider, then rerun rea doctor.`,
    },
  ];
};

const requiredDesktopBuildChecks = (
  checks: readonly DoctorCheck[],
): readonly DoctorCheck[] => {
  const required = checks.filter(
    ({ name }) =>
      isDesktopBuildCheck(name) && !isDesktopBuildInformationalCheck(name),
  );
  return required.length > 0
    ? required
    : [
        {
          name: `provider:${DESKTOP_BUILD_PROVIDER_ID}`,
          ok: false,
          classification: "unknown",
          detail: "This doctor host does not check desktop build hosts.",
          remediation: "Run rea doctor --provider desktop_build from the CLI.",
        },
      ];
};

const undetectedRegistrationCheck = (client: string): DoctorCheck => {
  const manual = manualRegistrationRemediation(client);
  return {
    name: `registration:${client}`,
    ok: false,
    classification: "config_drift",
    detail:
      manual === undefined
        ? `Requested client ${client} was not detected.`
        : `${client} is not registered through a local configuration file.`,
    remediation:
      manual ??
      `Install or select ${client}, then run rea setup --client ${client}.`,
  };
};

export const clientRegistrationCheck = (
  status: ClientRegistrationStatus,
): DoctorCheck => {
  const aligned = status.state === "aligned";
  return {
    name: `registration:${status.client}`,
    ok: aligned,
    classification: aligned
      ? "healthy"
      : status.state === "unknown"
        ? "unknown"
        : "config_drift",
    detail: status.config_path,
    ...(status.scope === undefined ? {} : { details: { scope: status.scope } }),
    ...(aligned ? {} : { remediation: status.remediation }),
  };
};

const selectedSkillCheck = (
  state: DoctorScopeInput["skillState"],
  checks: readonly DoctorCheck[],
): DoctorCheck =>
  checks.find(({ name }) => name === "skill:identity") ?? {
    name: "skill:identity",
    ok: state === "aligned",
    classification:
      state === "aligned"
        ? "healthy"
        : state === "unknown"
          ? "unknown"
          : "config_drift",
    ...(state === "aligned"
      ? { detail: "Installed REA skill identity is aligned." }
      : {
          remediation:
            state === "unmanaged"
              ? "Use regular skill directories, or run rea setup with --skill=false to configure the client without installing the skill."
              : state === "unknown"
                ? "Verify access to the reported skill files before retrying."
                : "Run rea setup to update the installed REA skill.",
        }),
  };

const doctorProviderCheckName = (providerId: string, name: string): boolean =>
  name === providerId || name.startsWith(`${providerId}-`);
