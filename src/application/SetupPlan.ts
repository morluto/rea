import { dirname } from "node:path";

import { SetupSkillInstallError, type SkillDestination } from "./SetupSkill.js";
import type { LinuxPackageFamily } from "./HopperReleaseFeed.js";
import {
  hopperSetupSupport,
  linuxHopperInstallDisclosure,
  type HopperSetupSupport,
} from "./LinuxHopper.js";
import { macHopperInstallDisclosure } from "./MacHopper.js";
import { macHopperUserApplicationPath } from "../hopperPaths/MacHopperPaths.js";
import {
  SYSTEM_PACKAGE_MANAGER_TARGET,
  type ClientConfigurationInspection,
  type SetupAction,
  type SetupActionTarget,
  type SetupClientState,
  type SetupHost,
  type SetupProviderEnvironment,
} from "./SetupTypes.js";
import {
  appDataRedirection,
  quitBeforeSetupPrerequisite,
  registrationPersistenceDetail,
  type SetupClient,
} from "./SupportedClients.js";
import { redirectedWriteBlocker } from "../filesystem/MsixPackageStorage.js";
import type { DoctorReport } from "./Doctor.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import { connectableClientIds, humanList } from "./SetupNextStep.js";
import { registrationEnvironmentProposal } from "./UserConfigurationLocation.js";

export interface SetupDiscovery {
  readonly initialDoctor: Awaited<ReturnType<SetupHost["doctor"]>>;
  readonly installHopper: boolean;
  readonly hopperInstall: HopperSetupSupport;
  readonly clients: readonly SetupClient[];
  readonly detectedClientIds: readonly string[];
  readonly defaultClientIds: readonly string[];
  readonly pickerClientIds: readonly string[];
  readonly clientStates: readonly SetupClientState[];
  readonly linuxPackageFamily?: LinuxPackageFamily;
}

export const discoverSetupState = async (input: {
  readonly host: SetupHost;
  readonly providerConfigured: boolean;
  readonly forceHopperInstall: boolean;
  readonly hopperLauncherConfigured?: boolean;
  readonly proposeHopper: boolean;
  readonly initialDoctor: DoctorReport;
}): Promise<SetupDiscovery> => {
  const { initialDoctor } = input;
  const linuxHopperRepairNeeded =
    input.hopperLauncherConfigured !== true &&
    initialDoctor.checks.some(
      ({ name, ok, detail }) =>
        !ok &&
        (name === "hopper-shared-libraries" ||
          name === "hopper-demo-runtime" ||
          (name === "hopper-version" && detail === "/opt/hopper/bin/Hopper")),
    );
  const linuxDistribution =
    input.host.platform === "linux"
      ? await input.host.linuxDistribution()
      : undefined;
  const hopperInstall = hopperSetupSupport(
    input.host,
    input.host.platform === "darwin"
      ? await input.host.macosVersion()
      : undefined,
    linuxDistribution,
  );
  const installHopper =
    input.forceHopperInstall ||
    (hopperInstall.supported !== false &&
      input.proposeHopper &&
      (!input.providerConfigured || linuxHopperRepairNeeded));
  const clients = await input.host.supportedClients();
  const detectedClients = await input.host.detectedClients(clients);
  const detectedIds = new Set(detectedClients.map(({ name }) => name));
  const registrations = initialDoctor.identity?.registrations ?? [];
  const registrationByClient = new Map(
    registrations.map((registration) => [registration.client, registration]),
  );
  const clientStates = clients.map((client): SetupClientState => {
    const registration = registrationByClient.get(client.name);
    const commandIdentity = registration?.command_identity;
    const ownedRegistration =
      (registration?.state === "aligned" || registration?.state === "stale") &&
      commandIdentity === "owned";
    const configured = ownedRegistration;
    const status: SetupClientState["status"] =
      registration?.state === "invalid"
        ? "invalid"
        : registration?.state === "unknown" ||
            ((registration?.state === "aligned" ||
              registration?.state === "stale") &&
              commandIdentity === "unknown")
          ? "unknown"
          : commandIdentity === "foreign"
            ? "foreign"
            : ownedRegistration && registration.state === "aligned"
              ? "configured"
              : ownedRegistration && registration.state === "stale"
                ? "needs_configuration"
                : detectedIds.has(client.name)
                  ? "needs_configuration"
                  : "missing";
    const detected = detectedIds.has(client.name);
    const remediation =
      client.configPathError ??
      (status === "invalid" || status === "foreign" || status === "unknown"
        ? registration?.remediation
        : undefined);
    return {
      client,
      detected,
      configured,
      status,
      ...(detected && remediation ? { remediation } : {}),
    };
  });
  const defaultClientIds = registrations
    .filter(
      (registration) =>
        (registration.state === "aligned" || registration.state === "stale") &&
        registration.command_identity === "owned",
    )
    .map(({ client }) => client);
  return {
    initialDoctor,
    installHopper,
    hopperInstall,
    clients,
    detectedClientIds: detectedClients
      .filter(({ format }) => format !== "unsupported")
      .map(({ name }) => name),
    defaultClientIds,
    pickerClientIds: pickerClientIds(defaultClientIds, clientStates),
    clientStates,
    ...(linuxDistribution?.packageFamily === undefined
      ? {}
      : { linuxPackageFamily: linuxDistribution.packageFamily }),
  };
};

const blockedSetupPlan = (
  selectedClients: readonly SetupClient[],
  blocker: string,
  blockedClientIds: readonly string[] = [],
) => ({
  plannedActions: [],
  selectedClients,
  clientsToConfigure: [],
  skillClientsToInstall: [],
  blocker,
  blockedClientIds,
});

export const planSetupActions = async (input: {
  readonly dshToolLoading?: SetupClient["dshToolLoading"];
  readonly discovery: SetupDiscovery;
  readonly host: SetupHost;
  readonly providerEnvironment: SetupProviderEnvironment;
  readonly command: readonly string[];
  readonly clientIds: readonly string[];
  readonly skillClientIds: readonly string[];
  readonly skillMode: "offer" | "check" | "skip";
  readonly clientEnvironments?:
    | Readonly<Record<string, SetupProviderEnvironment>>
    | undefined;
}): Promise<{
  readonly plannedActions: readonly SetupAction[];
  readonly selectedClients: readonly SetupClient[];
  readonly clientsToConfigure: readonly SetupClient[];
  readonly skillClientsToInstall: readonly string[];
  readonly blocker?: string;
  readonly blockedClientIds?: readonly string[];
}> => {
  const byId = new Map(
    input.discovery.clients.map((client) => [client.name, client]),
  );
  const unknownClient = input.clientIds.find((id) => !byId.has(id));
  if (unknownClient !== undefined) {
    return blockedSetupPlan([], `Unsupported setup client: ${unknownClient}.`);
  }
  const selectedClients = input.clientIds.flatMap((id) => {
    const client = byId.get(id);
    if (client === undefined) return [];
    return id === "dsh" && input.dshToolLoading !== undefined
      ? [{ ...client, dshToolLoading: input.dshToolLoading }]
      : [client];
  });
  const hopperCache = input.host.linuxHopperReleaseCache;
  if (input.discovery.installHopper && hopperCache?.ok === false)
    return blockedSetupPlan(selectedClients, hopperCache.error.message);
  if (
    selectedClients.length > 0 &&
    input.host.registrationCommandBlocker !== undefined
  )
    return blockedSetupPlan(
      selectedClients,
      input.host.registrationCommandBlocker,
    );
  const inspections = await inspectSelectedClients(input, selectedClients);
  if ("blocker" in inspections)
    return blockedSetupPlan(
      selectedClients,
      inspections.blocker,
      inspections.clientIds,
    );
  const skillDestinations: SkillDestination[] = [];
  try {
    if (input.skillMode !== "skip") {
      const destinations = input.host.skillDestinations(input.skillClientIds);
      for (const destination of destinations) {
        const clients =
          destinations.length === 1
            ? input.skillClientIds
            : [destination.client];
        if (
          input.skillMode === "offer" ||
          (await input.host.skillNeedsInstall(clients))
        )
          skillDestinations.push(destination);
      }
    }
  } catch (cause: unknown) {
    if (!(cause instanceof SetupSkillInstallError)) throw cause;
    return blockedSetupPlan(selectedClients, cause.remediation);
  }
  const clientPlans = plannedClientWrites(
    inspections,
    input.discovery.installHopper,
  );
  const plannedActions = setupPlan({
    platform: input.host.platform,
    homeDirectory: input.host.homeDirectory,
    ...(hopperCache?.ok === true
      ? { hopperCacheDirectory: hopperCache.value }
      : {}),
    installHopper: input.discovery.installHopper,
    installSkill: skillDestinations.length > 0,
    skillDestinations,
    clients: clientPlans,
    providerEnvironment: input.providerEnvironment,
    clientEnvironments: input.clientEnvironments,
    ...(input.discovery.linuxPackageFamily === undefined
      ? {}
      : { linuxPackageFamily: input.discovery.linuxPackageFamily }),
    command: input.command,
  });
  const blocker =
    (clientPlans.length > 0
      ? input.host.registrationCommandBlocker
      : undefined) ??
    redirectedWriteBlocker(
      appDataRedirection(input.discovery.clients),
      [
        ...plannedActions
          .filter(({ kind }) => kind !== "install_hopper")
          .map(({ target }) => target),
        ...clientPlans.flatMap(({ additionalTargetPath }) =>
          additionalTargetPath === undefined ? [] : [additionalTargetPath],
        ),
      ],
      "setup",
    );
  return {
    plannedActions,
    selectedClients,
    clientsToConfigure: clientPlans.map(({ client }) => client),
    skillClientsToInstall: skillDestinations.map(({ client }) => client),
    ...(blocker === undefined ? {} : { blocker }),
  };
};

export const plannableClientIds = async (
  host: SetupHost,
  discovery: SetupDiscovery,
  providerEnvironment: SetupProviderEnvironment,
): Promise<readonly string[]> => {
  const candidates = new Set(discovery.pickerClientIds);
  const inspections = await Promise.all(
    discovery.clients
      .filter(({ name }) => candidates.has(name))
      .map(async (client) => ({
        client,
        inspection: await host.inspectClientConfiguration(
          client,
          providerEnvironment,
          host.registrationCommand,
        ),
      })),
  );
  return inspections
    .filter(({ inspection }) => inspection.status !== "invalid")
    .map(({ client }) => client.name);
};

const sentence = (text: string): string => {
  const trimmed = text.trimEnd();
  if (trimmed.includes("\n")) return `${trimmed}\n`;
  return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
};

type ClientInspections = readonly {
  readonly client: SetupClient;
  readonly inspection: ClientConfigurationInspection;
}[];

const inspectSelectedClients = async (
  input: Parameters<typeof planSetupActions>[0],
  selectedClients: readonly SetupClient[],
): Promise<
  | ClientInspections
  | { readonly blocker: string; readonly clientIds: readonly string[] }
> => {
  const byOwner = new Map<string, readonly SetupClient[]>();
  for (const client of selectedClients) {
    const owner = client.registrationOwner ?? client.name;
    byOwner.set(owner, [...(byOwner.get(owner) ?? []), client]);
  }
  const writeClients = [...byOwner.values()].flatMap((sharing) =>
    sharing.slice(0, 1).map((client) => ({ client, sharing })),
  );
  const inspections = await Promise.all(
    writeClients.map(async ({ client, sharing }) => ({
      client,
      sharing,
      inspection: await input.host.inspectClientConfiguration(
        client,
        clientEnvironment(input, client),
        input.command,
      ),
    })),
  );
  const invalid = inspections.flatMap(({ sharing, inspection }) =>
    inspection.status === "invalid"
      ? [{ sharing, remediation: inspection.remediation }]
      : [],
  );
  return invalid.length === 0
    ? inspections
    : {
        blocker: invalid
          .map(
            ({ sharing, remediation }) =>
              `${humanList(sharing.map(({ displayName, name }) => displayName ?? name))}: ${sentence(remediation)}`,
          )
          .join(" "),
        clientIds: invalid.flatMap(({ sharing }) =>
          sharing.map(({ name }) => name),
        ),
      };
};

export const clientEnvironment = (
  input: {
    readonly providerEnvironment: SetupProviderEnvironment;
    readonly clientEnvironments?:
      | Readonly<Record<string, SetupProviderEnvironment>>
      | undefined;
  },
  client: SetupClient,
): SetupProviderEnvironment => ({
  ...input.providerEnvironment,
  ...input.clientEnvironments?.[client.name],
  ...(client.dshToolLoading === "on-demand"
    ? { REA_MCP_TOOL_CATALOG_PROFILE: "full" }
    : {}),
});

const plannedClientWrites = (
  inspections: ClientInspections,
  installHopper: boolean,
) =>
  inspections.flatMap(({ client, inspection }) =>
    client.format !== "unsupported" &&
    (inspection.status === "create" ||
      inspection.status === "update" ||
      (installHopper && inspection.status === "already_current"))
      ? [
          {
            client: inspection.targetClient ?? client,
            operation:
              inspection.status === "already_current"
                ? ("update" as const)
                : inspection.status,
            ...(inspection.status !== "already_current" &&
            inspection.backupPath !== undefined
              ? { backupPath: inspection.backupPath }
              : {}),
            ...(inspection.additionalTargetPath === undefined
              ? {}
              : { additionalTargetPath: inspection.additionalTargetPath }),
            ...(inspection.targets === undefined ||
            inspection.targets.length === 0
              ? inspection.additionalTargetPath === undefined ||
                inspection.status !== "already_current"
                ? {}
                : {
                    targets: [
                      {
                        path: inspection.additionalTargetPath,
                        operation: "update" as const,
                      },
                      {
                        path: (inspection.targetClient ?? client).configPath,
                        operation: "update" as const,
                      },
                    ],
                  }
              : { targets: inspection.targets }),
          },
        ]
      : [],
  );

const setupPlan = (input: {
  readonly platform: NodeJS.Platform;
  readonly homeDirectory: string;
  readonly hopperCacheDirectory?: string;
  readonly installHopper: boolean;
  readonly installSkill: boolean;
  readonly skillDestinations: readonly SkillDestination[];
  readonly clients: readonly {
    readonly client: SetupClient;
    readonly operation: "create" | "update";
    readonly backupPath?: string;
    readonly additionalTargetPath?: string;
    readonly targets?: readonly SetupActionTarget[];
  }[];
  readonly providerEnvironment: SetupProviderEnvironment;
  readonly clientEnvironments?:
    | Readonly<Record<string, SetupProviderEnvironment>>
    | undefined;
  readonly linuxPackageFamily?: LinuxPackageFamily;
  readonly command: readonly string[];
}): readonly SetupAction[] => [
  ...(input.installHopper
    ? [
        {
          id: "install_hopper",
          kind: "install_hopper" as const,
          label: "Hopper deep-analysis provider",
          target:
            input.platform === "darwin"
              ? macHopperUserApplicationPath(input.homeDirectory)
              : SYSTEM_PACKAGE_MANAGER_TARGET,
          detail:
            input.platform === "linux"
              ? `Download the current official Hopper demo, verify its PGP publisher and launcher bytes, and retain archive, public-key.asc and release.json under ${input.hopperCacheDirectory ?? `${input.homeDirectory}/.cache/rea/hopper-releases`}/<launcher-sha256> for offline verification. Preserve replaced damaged evidence beside it as <launcher-sha256>.backup-<id>. Install Hopper plus its Xvfb demo-session dependencies${input.linuxPackageFamily === "deb" ? ", including the shared library matching the distribution Python interpreter" : ""}. REA uses a private display and selects Hopper's offered demo mode for each analysis session.`
              : macHopperInstallDisclosure.detail,
          external: true,
          operation: "install" as const,
          ...(input.platform === "linux"
            ? input.linuxPackageFamily === undefined
              ? {}
              : linuxDisclosure(input.linuxPackageFamily)
            : {
                networkOrigins: macHopperInstallDisclosure.networkOrigins,
                commands: macHopperInstallDisclosure.commands,
              }),
        },
      ]
    : []),
  ...input.clients
    .filter(({ client }) => client.format !== "unsupported")
    .map(
      ({
        client,
        operation,
        backupPath,
        additionalTargetPath,
        targets,
      }): SetupAction => {
        const prerequisite = quitBeforeSetupPrerequisite(client);
        const environment = clientEnvironment(input, client);
        const toolFamilies = environment.REA_MCP_TOOL_FAMILIES;
        return {
          id: `configure_client:${client.name}`,
          kind: "configure_client",
          label: client.displayName ?? client.name,
          target: client.configPath,
          detail: `${clientConfigurationDetail(
            client,
            input.command,
            environment,
            input.installHopper,
          )}${additionalTargetPath === undefined ? "" : ` Setup also updates the REA registration in ${additionalTargetPath}, which loads before project configuration, so project settings keep precedence.`}`,
          ...(toolFamilies === undefined ? {} : { toolFamilies }),
          external: false,
          operation,
          ...(backupPath === undefined ? {} : { backupPath }),
          ...(targets === undefined ? {} : { targets }),
          ...(prerequisite === undefined ? {} : { prerequisite }),
        };
      },
    ),
  ...(input.installSkill
    ? input.skillDestinations.map(({ client, path }): SetupAction => ({
        id: client === "shared" ? "install_skill" : `install_skill:${client}`,
        kind: "install_skill",
        label:
          client === "claude_code"
            ? "REA skill for Claude Code"
            : "REA reverse-engineering skill",
        target: path,
        detail:
          client === "claude_code"
            ? "Install or update the REA skill in Claude Code's personal skill directory."
            : "Install or update the bundled REA reverse-engineering skill and on-demand references.",
        external: false,
        operation: "install",
      }))
    : []),
];

const linuxDisclosure = (family: LinuxPackageFamily) => {
  const disclosure = linuxHopperInstallDisclosure(
    family,
    process.getuid?.() === 0,
  );
  return {
    networkOrigins: disclosure.networkOrigins,
    commands: disclosure.commands,
    integrity: disclosure.integrity,
  };
};

export const hopperInstallRefusal = (
  discovery: Pick<SetupDiscovery, "installHopper" | "hopperInstall">,
): string | undefined =>
  discovery.installHopper && discovery.hopperInstall.supported === false
    ? discovery.hopperInstall.remediation
    : undefined;

const clientConfigurationDetail = (
  client: SetupClient,
  command: readonly string[],
  environment: SetupProviderEnvironment,
  installHopper: boolean,
): string => {
  const { configHomeFallback, overrides } =
    registrationEnvironmentProposal(environment);
  const entries = Object.entries(overrides)
    .sort(([left], [right]) => compareUnicodeCodePoints(left, right))
    .map(([name, value]) => `${name}=${value}`);
  const environmentDetail =
    entries.length === 0
      ? " No additional provider environment variables. Existing server environment overrides are retained."
      : ` Detected provider environment: ${entries.join(", ")}. Existing server environment overrides are retained; detected values replace matching keys.`;
  const locatorDetail =
    configHomeFallback === undefined
      ? ""
      : ` If the registration has no XDG_CONFIG_HOME, setup will record ${configHomeFallback} so it can find the saved REA settings.`;
  const hopperDetail = installHopper
    ? environment.HOPPER_LAUNCHER_PATH === undefined
      ? " If this plan installs Hopper, REA will add HOPPER_LAUNCHER_PATH using the launcher path reported by that installation."
      : " The HOPPER_LAUNCHER_PATH value shown above is the current fallback; if this plan installs Hopper, REA will replace it with the launcher path reported by that installation."
    : "";
  const loading =
    client.dshToolLoading === "on-demand"
      ? " Set DSH toolLoading to on-demand. REA will offer the full catalog for the selected tool families. DSH will load each definition when needed and reuse it in this chat. Restart DSH and start a new chat after setup."
      : client.dshToolLoading === "eager"
        ? " Set DSH toolLoading to eager. DSH will load the selected tool definitions up front. Restart DSH and start a new chat after setup."
        : "";
  const persistence = registrationPersistenceDetail(client);
  const privateProfile =
    client.privateProfile === undefined
      ? ""
      : ` The profile is private: REA sets its folder ${dirname(client.configPath)} to mode 0700 and the file to 0600.`;
  return `Add the REA MCP registration for ${client.displayName ?? client.name}; preserve unrelated configuration. The backup path reflects the configuration inspected for this plan; if that file changes before execution, setup will select a recovery path for its current contents. Command: ${command.map((part) => JSON.stringify(part)).join(" ")}.${loading}${environmentDetail}${locatorDetail}${hopperDetail}${privateProfile}${persistence === undefined ? "" : ` ${persistence}`}`;
};

const pickerClientIds = (
  defaultClientIds: readonly string[],
  clientStates: readonly SetupClientState[],
): readonly string[] => [
  ...new Set([...defaultClientIds, ...connectableClientIds(clientStates)]),
];
