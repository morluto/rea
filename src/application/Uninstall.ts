import {
  item,
  type UninstallFileSystem,
  type UninstallItem,
} from "./UninstallShared.js";
import {
  clientRegistrationRemoval,
  collapseUninstallItems,
  enabledRegistration,
  ownedRegistrationRemoval,
  registrationPresent,
  registrationRemovalDocument,
  resolveUninstallConfigPath,
  retainedRegistration,
  uninstallConfigPaths,
} from "./UninstallClientConfiguration.js";
import {
  inspectManagedSkill,
  purgeSelectedData,
  removeManagedSkills,
} from "./UninstallDataAndSkills.js";
import { clientProjectConfigurationPaths } from "./SupportedClientLocations.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { appendCallerPath } from "../filesystem/callerPath.js";
import {
  isClientConfigurationCleanupFailure,
  retryClientConfigurationCleanup,
} from "./ClientConfigurationCleanup.js";
import {
  clientConfigurationServersKey,
  clientConfigurationSyntaxName,
  parseClientConfiguration,
  serializeClientConfiguration,
  clientServerPath,
  legacyClientServerPath,
  effectiveClientServer,
  type ClientConfigurationDocument,
  type ClientConfigurationFormat,
} from "./ClientConfigurationDocument.js";
import { err, ok, type Result } from "../domain/result.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import {
  AnalysisError,
  type AnalysisCleanupObservation,
} from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { copyFile, lstat, realpath, rm, rmdir } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { homeDirectoryFromEnvironment } from "../config/homeDirectory.js";
import { dirname } from "node:path";
import { withinLexicalDirectory } from "../filesystem/cacheDirectory.js";

import { ClientConfigurationPublication } from "./ClientConfigurationPublication.js";
import {
  inlineCaution,
  inlineRegistrationOrigins,
  inlineSources,
  effectiveClientConfiguration,
  mergeClientConfigurationDocuments,
  mimoCodeNormalizedEntryDocument,
  projectDocumentFormat,
  readApplicableMimoCodeClaudeImport,
  readMimoCodeProjectRegistration,
  readEffectiveClientRegistrationConfiguration,
  type ClientConfigurationSource,
} from "./ClientConfigurationFiles.js";
import {
  clientRegistrationOwnership,
  parseClientRegistrationActivation,
} from "./ClientRegistration.js";
import {
  mimoCodeClaudeImportDocument,
  readMimoCodeClaudeImport,
} from "./MimoCodeClaudeImport.js";

import { PRODUCT_IDENTITY } from "../identity.js";
import { isRecord } from "../kernel/isRecord.js";
import { readSkillFile, skillDestinationSelection } from "./SetupSkill.js";
import { dshDocument } from "./DshCordisPatch.js";
import { isMissingPathError } from "../filesystem/isMissingPathError.js";
import { isEnoentError } from "./ClientConfigPath.js";
import {
  preserveCurrentRecoveryBackup,
  type RecoveryBackupPreservationOptions,
} from "./SetupRecoveryBackup.js";
import { preservePrivateRecoveryBackup } from "./ClientRegistrationBackup.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import {
  InvalidUtf8FileError,
  readRegularFileText,
  bindRegularFileCleanup,
} from "../process/RegularFileRead.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
} from "../resources/index.js";
import {
  appDataRedirection,
  clientOwnershipEvidencePaths,
  clientSharedRegistrationPaths,
  manualRegistrationRemediation,
  registrationWriteBlocker,
  resolveSupportedClients,
  type ClientSystemPaths,
  type SetupClient,
} from "./SupportedClients.js";
import {
  redirectedWriteBlocker,
  type MsixPackageView,
} from "../filesystem/MsixPackageStorage.js";

const systemFileSystem = (
  resources: ArtifactResourceScope,
): UninstallFileSystem => ({
  readText: (path) => readRegularFileText(path, { resources }),
  readRegularText: (path) => readSkillFile(path, resources),
  copy: (source, destination) =>
    copyFile(source, destination, fsConstants.COPYFILE_EXCL),
  publishConfiguration: (path, contents, original) =>
    ClientConfigurationPublication.write(path, contents, original),
  stat: (path) => lstat(path),
  realpath: (path) => realpath(path),
  remove: (path, recursive = true) => rm(path, { recursive }),
  removeEmptyDirectory: (path) => rmdir(path),
});

export interface UninstallResult {
  readonly status: "complete" | "failed" | "cancelled";
  readonly items: readonly UninstallItem[];
  readonly cleanup?: AnalysisCleanupObservation | undefined;
}

export interface UninstallClient extends SetupClient {
  readonly applicability?: "unverified";
  readonly documentFormat?: ClientConfigurationFormat;
  readonly sharedWith?: readonly string[];
}

export interface UninstallRemovals {
  readonly clients: readonly UninstallClient[];
  readonly skills: readonly string[];
}

export interface UninstallPlan extends UninstallRemovals {
  readonly purgeData: boolean;
}

export interface UninstallHost {
  clients(): Promise<readonly UninstallClient[]>;
  inspectClient(client: UninstallClient): Promise<UninstallItem | undefined>;
  removeClient(client: UninstallClient): Promise<UninstallItem>;
  inspectSkill?(): Promise<UninstallItem | undefined>;
  plannedRemovals(clients: readonly UninstallClient[]): UninstallRemovals;
  removeSkill(): Promise<UninstallItem>;
  purgeData(): Promise<readonly UninstallItem[]>;
  close?(): Promise<AnalysisError | undefined>;
}

const uninstallCleanupError = (cause: unknown): AnalysisError => {
  if (cause instanceof AnalysisError && cause.carriesCleanup) return cause;
  const cleanup = ArtifactReaderFailure.cleanupObservation(cause, []);
  const error = new ProviderCleanupError(
    "uninstall",
    cleanup.resources,
    { reason: cleanup.reason },
    { cause, cleanup, operation: "uninstall" },
  );
  bindRegularFileCleanup(cause, error);
  return error;
};

export const runUninstall = async (
  purgeData: boolean,
  host: UninstallHost,
  approve?: (plan: UninstallPlan) => Promise<boolean>,
): Promise<UninstallResult> => {
  let result: UninstallResult | undefined;
  let primaryFailure: unknown;
  let failed = false;
  try {
    const clients = await host.clients();
    let blocked = await uninstallBlockers(clients, host);
    let approved = true;
    if (blocked.length === 0 && approve !== undefined) {
      const plan = { ...host.plannedRemovals(clients), purgeData };
      approved = await approve(plan);
      if (approved) {
        blocked = await uninstallBlockers(clients, host);
        if (
          blocked.length === 0 &&
          !includesRemovals(plan, host.plannedRemovals(clients))
        )
          blocked = [
            item(
              "approval",
              "failed",
              "More REA settings or guides appeared after the list was shown. Run uninstall again to review the new list.",
            ),
          ];
      }
    }
    const items: UninstallItem[] = !approved
      ? []
      : blocked.length > 0
        ? [
            ...blocked,
            item(
              "uninstall",
              "skipped",
              "No REA registration, skill, or data was removed. Repair each failed configuration, then rerun uninstall.",
            ),
          ]
        : await removeAll(clients, purgeData, host);
    items.push({
      name: "analysis_engine",
      status: "retained",
      detail: "Hopper is not owned by REA uninstall.",
    });
    const reported = collapseUninstallItems(
      projectSharedRegistrations(items, clients),
    );
    result = {
      status: !approved
        ? "cancelled"
        : reported.some(({ status }) => status === "failed")
          ? "failed"
          : "complete",
      items: reported,
    };
  } catch (cause: unknown) {
    failed = true;
    primaryFailure = cause;
  }
  let cleanupFailure: AnalysisError | undefined;
  try {
    const report = await host.close?.();
    cleanupFailure =
      report === undefined ? undefined : uninstallCleanupError(report);
  } catch (cause: unknown) {
    cleanupFailure = uninstallCleanupError(cause);
  }
  if (cleanupFailure !== undefined && !cleanupFailure.cleanupIncomplete)
    cleanupFailure = undefined;
  if (failed) {
    if (cleanupFailure !== undefined) {
      if (primaryFailure instanceof AnalysisError)
        throw analysisErrorWithCleanupDependencies(
          primaryFailure,
          cleanupFailure,
          "uninstall",
        );
      throw new AggregateError(
        [primaryFailure, cleanupFailure],
        "Uninstall failed and its resource cleanup remains incomplete.",
        { cause: primaryFailure },
      );
    }
    throw primaryFailure;
  }
  if (result === undefined)
    throw new Error("Uninstall result was not produced.");
  if (cleanupFailure === undefined) return result;
  const items = collapseUninstallItems([
    ...result.items,
    item(
      "uninstall_cleanup",
      "failed",
      `Uninstall resource cleanup failed: ${cleanupFailure.cleanup?.reason ?? cleanupFailure.message}${cleanupFailure.cleanupResources.length === 0 ? "" : ` (${cleanupFailure.cleanupResources.join(", ")})`}`,
    ),
  ]);
  const retained = cleanupFailure;
  return {
    status: "failed",
    items,
    get cleanup() {
      return retained.cleanupIncomplete
        ? {
            reason: retained.cleanup?.reason ?? retained.message,
            resources: retained.cleanupResources,
          }
        : undefined;
    },
  };
};

const uninstallBlockers = async (
  clients: readonly UninstallClient[],
  host: UninstallHost,
): Promise<readonly UninstallItem[]> => {
  const blocked: UninstallItem[] = [];
  for (const client of clients) {
    const blocking = await host.inspectClient(client);
    if (blocking !== undefined)
      blocked.push({ ...blocking, configuration_path: client.configPath });
  }
  const skillBlocker = await host.inspectSkill?.();
  if (skillBlocker !== undefined) blocked.push(skillBlocker);
  return blocked;
};

const includesRemovals = (
  approved: UninstallRemovals,
  current: UninstallRemovals,
): boolean =>
  current.clients.every((client) => approved.clients.includes(client)) &&
  current.skills.every((path) => approved.skills.includes(path));

const removeAll = async (
  clients: readonly UninstallClient[],
  purgeData: boolean,
  host: UninstallHost,
): Promise<UninstallItem[]> => {
  const items: UninstallItem[] = [];
  const stopped = (): UninstallItem[] => [
    ...items,
    item(
      "uninstall",
      "skipped",
      "Uninstall stopped at this failure; the items above report what changed. Repair the failed removal, then rerun uninstall.",
    ),
  ];
  for (const client of clients) {
    const removed = await host.removeClient(client);
    items.push({ ...removed, configuration_path: client.configPath });
    if (removed.status === "failed") return stopped();
  }
  const skill = await host.removeSkill();
  items.push(skill);
  if (skill.status === "failed") return stopped();
  if (purgeData) items.push(...(await host.purgeData()));
  return items;
};

const projectSharedRegistrations = (
  items: readonly UninstallItem[],
  clients: readonly UninstallClient[],
): UninstallItem[] => {
  const readersByRegistration = new Map<string, readonly string[]>();
  for (const client of clients)
    if (client.sharedWith !== undefined && client.sharedWith.length > 0)
      readersByRegistration.set(
        JSON.stringify([client.name, client.configPath]),
        client.sharedWith,
      );
  if (readersByRegistration.size === 0) return [...items];
  return items.flatMap((next) => {
    const readers =
      next.configuration_path === undefined
        ? undefined
        : readersByRegistration.get(
            JSON.stringify([next.name, next.configuration_path]),
          );
    if (readers === undefined) return [next];
    const { name, ...action } = next;
    return [name, ...readers].map((reader) => ({ ...action, name: reader }));
  });
};

/**
 * Ownership is a readable, recognizable REA-owned row, never the shared
 * file's existence. An unrelated malformed file must not establish ownership;
 * it stays retained without blocking other removals.
 */
const hasOwnershipEvidence = async (
  client: UninstallClient,
  fileSystem: UninstallFileSystem,
): Promise<boolean> => {
  for (const path of clientOwnershipEvidencePaths(client)) {
    let original: string;
    try {
      original = await fileSystem.readText(path);
    } catch (cause: unknown) {
      if (!(cause instanceof RegularFileCleanupFailure)) continue;
      if (cause.outcome.kind !== "completed") continue;
      const completed: unknown = cause.outcome.value;
      if (typeof completed !== "string") continue;
      original = completed;
    }
    const parsed = parseClientConfiguration(
      original,
      client.documentFormat ?? client.format,
    );
    if (!parsed.ok) continue;
    const removal = clientRegistrationRemoval(parsed.value, original, client);
    const owned = removal.ok ? removal.value : removal.error.owned;
    if (owned.removeNative || owned.legacyPath !== undefined) return true;
  }
  return false;
};

interface DiscoveryProbe {
  readonly applicable: boolean;
  readonly unresolved: boolean;
}

const discoveryApplicability = async (
  discoveryPaths: readonly string[] | undefined,
  fileSystem: UninstallFileSystem,
): Promise<DiscoveryProbe> => {
  if (discoveryPaths === undefined)
    return { applicable: true, unresolved: false };
  let applicable = false;
  let unresolved = false;
  for (const path of discoveryPaths) {
    try {
      const stats = await fileSystem.stat(path);
      if (stats.isSymbolicLink() && fileSystem.realpath !== undefined)
        await fileSystem.realpath(path);
      return { applicable: true, unresolved: false };
    } catch (cause: unknown) {
      if (!isEnoentError(cause)) unresolved = true;
    }
  }
  return { applicable, unresolved };
};

interface ClientConfigClaim {
  readonly client: SetupClient;
  readonly configPath: string;
  readonly fallback: boolean;
  readonly registrationOwner?: string;
}

interface SharedConfigPath {
  readonly owner: ClientConfigClaim;
  readonly readers: readonly ClientConfigClaim[];
}

const sharedConfigPaths = (
  clients: readonly SetupClient[],
): readonly SharedConfigPath[] => {
  const claimsByPath = new Map<string, ClientConfigClaim[]>();
  for (const client of clients)
    for (const claim of [
      ...uninstallConfigPaths(client).map((configPath) => ({
        client,
        configPath,
        fallback: false,
        ...(configPath === client.configPath &&
        client.registrationOwner !== undefined
          ? { registrationOwner: client.registrationOwner }
          : {}),
      })),
      ...(client.zcodeFallbackPath === undefined
        ? []
        : [
            {
              client,
              configPath: client.zcodeFallbackPath,
              fallback: true,
            },
          ]),
    ])
      claimsByPath.set(claim.configPath, [
        ...(claimsByPath.get(claim.configPath) ?? []),
        claim,
      ]);
  return [...claimsByPath.values()].flatMap((claims): SharedConfigPath[] => {
    const fallbacks = claims.filter((claim) => claim.fallback);
    const owners = claims.filter(
      (claim) => !claim.fallback && claim.registrationOwner === undefined,
    );
    if (owners.length > 0)
      return owners.map((owner) => {
        const format = owner.client.format;
        const readers =
          format !== undefined &&
          format !== "unsupported" &&
          format !== "dsh" &&
          clientConfigurationServersKey(format) ===
            clientConfigurationServersKey("zcode_fallback")
            ? fallbacks
            : [];
        const aliases = claims.filter(
          (claim) => claim.registrationOwner === owner.client.name,
        );
        return { owner, readers: [...aliases, ...readers] };
      });
    const [only] = fallbacks;
    if (only === undefined)
      throw new Error("A configuration path has no claiming client.");
    return [{ owner: only, readers: [] }];
  });
};

export const systemUninstallHost = (
  selectedHome: string | undefined = undefined,
  selectedFileSystem: UninstallFileSystem | undefined = undefined,
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
  systemPaths: ClientSystemPaths = {},
  projectDirectory?: string,
): UninstallHost => {
  const home =
    selectedHome ?? homeDirectoryFromEnvironment(environment, platform);
  const resources = new ArtifactResourceScope();
  // Whole-operation admission must not share a gate with its nested file reads:
  // a peer's pending cleanup otherwise waits for the operation requesting it.
  const configurationOperations = new ArtifactResourceScope();
  const fileSystem = selectedFileSystem ?? systemFileSystem(resources);
  const preflightOwnedClients = new WeakSet<UninstallClient>();
  let ownedSkillPaths: readonly string[] = [];
  const projectTargets = new WeakMap<UninstallClient, ProjectUninstallTarget>();
  const retainedLowerOnly = new WeakMap<UninstallClient, UninstallItem>();
  const inlineReported = new Set<string>();
  const lowerLayerRegistration = async (
    client: UninstallClient,
    ownershipEstablished: boolean,
    upper?: ClientConfigurationSource,
    inline: readonly ClientConfigurationSource[] = [],
  ): Promise<
    | { readonly kind: "item"; readonly item: UninstallItem }
    | { readonly kind: "entry"; readonly entry: unknown }
  > => {
    const lowerLayers: ClientConfigurationSource[] = [];
    for (const configPath of client.configPaths ?? []) {
      if (configPath === client.configPath) {
        if (upper !== undefined) lowerLayers.push(upper);
        continue;
      }
      const layer = await readClientConfiguration(
        { ...client, configPath },
        fileSystem,
        resources,
        ownershipEstablished,
        "read_only",
      );
      if (layer.kind === "item") {
        if (layer.item.status !== "skipped") return layer;
        continue;
      }
      lowerLayers.push({ ...layer.parsed, sourcePath: configPath });
    }
    if (upper !== undefined && !client.configPaths?.includes(client.configPath))
      lowerLayers.push(upper);
    lowerLayers.push(...inline);
    return {
      kind: "entry",
      entry: effectiveClientConfiguration(lowerLayers, undefined, platform)
        ?.servers[PRODUCT_IDENTITY.mcpServerKey],
    };
  };
  const retainLowerOnlyRegistration = async (
    client: UninstallClient,
    ownershipEstablished: boolean,
    upper?: ClientConfigurationSource,
  ): Promise<UninstallItem | undefined> => {
    const inline = client.inlineConfiguration;
    const inlineEntry =
      inline === undefined
        ? undefined
        : effectiveClientConfiguration(
            inlineSources(client),
            undefined,
            platform,
          )?.servers[PRODUCT_IDENTITY.mcpServerKey];
    if (
      inline !== undefined &&
      enabledRegistration(inlineEntry) &&
      clientRegistrationOwnership(inlineEntry, client) === "owned"
    ) {
      const remaining = await lowerLayerRegistration(
        client,
        ownershipEstablished,
        upper,
        inlineSources(client),
      );
      if (remaining.kind === "item") return remaining.item;
      if (
        !enabledRegistration(remaining.entry) ||
        clientRegistrationOwnership(remaining.entry, client) !== "owned"
      )
        return undefined;
      if (!inlineReported.has(client.name)) {
        inlineReported.add(client.name);
        const name = client.displayName ?? client.name;
        retainedLowerOnly.set(
          client,
          item(
            client.name,
            "failed",
            `${inline.origin} sets REA's enabled ${name} registration, and REA does not edit it, so the registration stays in effect after uninstall. Remove the ${PRODUCT_IDENTITY.mcpServerKey} entry from ${inline.origin}, then restart ${name}.${inlineCaution(client)}`,
          ),
        );
      }
      return undefined;
    }
    if (client.readOnlyLowerLayers !== true) return undefined;
    const lower = await lowerLayerRegistration(
      client,
      ownershipEstablished,
      upper,
    );
    if (lower.kind === "item") return lower.item;
    if (
      enabledRegistration(lower.entry) &&
      clientRegistrationOwnership(lower.entry, client) === "owned"
    )
      retainedLowerOnly.set(
        client,
        item(
          client.name,
          "failed",
          "REA's enabled registration is defined in a read-only configuration layer REA does not change, so it stays in effect after uninstall. Remove it with that layer's owner.",
        ),
      );
    return undefined;
  };
  let redirection: MsixPackageView | undefined;
  const clientWriteBlocker = (client: SetupClient): string | undefined =>
    registrationWriteBlocker(client, "uninstall") ??
    redirectedWriteBlocker(redirection, [client.configPath], "uninstall");
  const selectSkillDestinations = () => {
    const { destinations, issues } = skillDestinationSelection(
      home,
      undefined,
      environment,
      platform,
    );
    if (issues.length === 0) return ok(destinations);
    return err(
      item(
        "skill",
        "failed",
        issues.map(({ path, detail }) => `${detail} (${path})`).join(" "),
      ),
    );
  };
  const skillWriteBlocker = (path: string): string | undefined =>
    redirectedWriteBlocker(redirection, [path], "uninstall");
  return {
    clients: async () => {
      const supported = await resolveSupportedClients(
        home,
        platform,
        environment,
        systemPaths,
        resources,
      );
      redirection = appDataRedirection(supported);
      if (projectDirectory !== undefined) {
        const directory =
          await resolveProjectUninstallDirectory(projectDirectory);
        if (!directory.ok) throw directory.error;
        return resolveProjectUninstallClients(
          supported,
          directory.value,
          projectTargets,
          fileSystem,
          resources,
          platform,
        );
      }
      const probes = new Map<string, DiscoveryProbe>();
      for (const client of supported)
        probes.set(
          client.name,
          await discoveryApplicability(client.discoveryPaths, fileSystem),
        );
      const paths = sharedConfigPaths(supported);
      const clients: UninstallClient[] = [];
      for (const client of supported)
        for (const path of paths) {
          if (path.owner.client !== client) continue;
          const readers = path.readers.filter(({ client: reader }) => {
            const probe = probes.get(reader.name);
            return probe?.applicable === true || probe?.unresolved === true;
          });
          const probesForPath = [path.owner, ...readers].map(
            ({ client: participant }) =>
              probes.get(participant.name) ?? {
                applicable: false,
                unresolved: false,
              },
          );
          // Only definitive absence may soften failures for storage REA does
          // not own: a denied or failed probe leaves applicability unresolved,
          // and unresolved applicability must not downgrade shared-config
          // failures to retained. A denied product-local path means an unknown
          // registration state, which must stop uninstall instead of reporting
          // success.
          const applicability: Pick<UninstallClient, "applicability"> =
            probesForPath.some(({ applicable }) => applicable) ||
            probesForPath.some(({ unresolved }) => unresolved) ||
            !clientSharedRegistrationPaths(client).has(path.owner.configPath)
              ? {}
              : { applicability: "unverified" };
          clients.push({
            ...client,
            configPath: path.owner.configPath,
            ...(path.owner.fallback
              ? { format: "zcode_fallback" as const }
              : {}),
            ...applicability,
            ...(readers.length === 0
              ? {}
              : {
                  sharedWith: readers.map(({ client: reader }) => reader.name),
                }),
          });
        }
      return clients;
    },
    inspectClient: (client) =>
      configurationOperations.run(async () => {
        const project = projectTargets.get(client);
        if (project?.kind === "issue")
          return project.item.status === "failed" ? project.item : undefined;
        if (project?.kind === "planned") {
          const blocker = clientWriteBlocker(client);
          return blocker === undefined
            ? undefined
            : item(client.name, "failed", blocker);
        }
        const ownershipEstablished =
          client.sharedRegistration === true &&
          clientOwnershipEvidencePaths(client).length > 0 &&
          (await hasOwnershipEvidence(client, fileSystem));
        const read = await readClientConfiguration(
          client,
          fileSystem,
          resources,
          ownershipEstablished,
        );
        if (read.kind === "item") {
          if (read.item.status === "failed") return read.item;
          return read.item.status === "skipped"
            ? retainLowerOnlyRegistration(client, ownershipEstablished)
            : undefined;
        }
        const removal = clientRegistrationRemoval(
          read.parsed,
          read.original,
          client,
        );
        if (!removal.ok)
          return item(client.name, "failed", removal.error.detail);
        if (!removal.value.removeNative) {
          const unknown = await retainLowerOnlyRegistration(
            client,
            ownershipEstablished,
            { ...read.parsed, sourcePath: client.configPath },
          );
          if (unknown !== undefined) return unknown;
        }
        if (
          client.format === "zcode" &&
          removal.value.removeNative &&
          Object.keys(read.parsed.servers).length === 1 &&
          client.zcodeFallbackPath !== undefined
        ) {
          const fallbackClient: UninstallClient = {
            ...client,
            configPath: client.zcodeFallbackPath,
            configPaths: [client.zcodeFallbackPath],
            format: "zcode_fallback",
          };
          const fallback = await readClientConfiguration(
            fallbackClient,
            fileSystem,
            resources,
            true,
          );
          if (fallback.kind === "item") {
            if (fallback.item.status !== "skipped") return fallback.item;
          } else {
            const fallbackRemoval = clientRegistrationRemoval(
              fallback.parsed,
              fallback.original,
              fallbackClient,
            );
            if (!fallbackRemoval.ok)
              return item(client.name, "failed", fallbackRemoval.error.detail);
            const remaining = Object.keys(fallback.parsed.servers).filter(
              (name) =>
                name !== PRODUCT_IDENTITY.mcpServerKey ||
                !fallbackRemoval.value.removeNative,
            );
            if (remaining.length > 0)
              return item(
                client.name,
                "failed",
                "Removing REA's last native ZCode server would activate retained fallback servers; no change was made. Review the fallback configuration, then rerun uninstall.",
              );
          }
        }
        if (
          (client.format === "opencode" ||
            client.format === "kilo" ||
            client.format === "mimo_code") &&
          (removal.value.removeNative || removal.value.legacyPath !== undefined)
        ) {
          const originalLayers: ClientConfigurationSource[] = [];
          const remainingLayers: ClientConfigurationSource[] = [];
          for (const configPath of client.configPaths ?? [client.configPath]) {
            const layer =
              configPath === client.configPath
                ? read
                : await readClientConfiguration(
                    { ...client, configPath },
                    fileSystem,
                    resources,
                    ownershipEstablished,
                  );
            if (layer.kind === "item") {
              if (layer.item.status !== "skipped") return layer.item;
              continue;
            }
            const layerRemoval = clientRegistrationRemoval(
              layer.parsed,
              layer.original,
              client,
            );
            if (!layerRemoval.ok)
              return item(client.name, "failed", layerRemoval.error.detail);
            originalLayers.push({ ...layer.parsed, sourcePath: configPath });
            const servers = { ...layer.parsed.servers };
            const legacyServers = { ...layer.parsed.legacyServers };
            const name = PRODUCT_IDENTITY.mcpServerKey;
            if (layerRemoval.value.removeNative) delete servers[name];
            if (layerRemoval.value.legacyPath !== undefined)
              delete legacyServers[name];
            remainingLayers.push({
              ...layer.parsed,
              servers,
              legacyServers,
              sourcePath: configPath,
            });
          }
          const inline = client.inlineConfiguration;
          originalLayers.push(...inlineSources(client));
          remainingLayers.push(...inlineSources(client));
          const selected = effectiveClientConfiguration(
            originalLayers,
            undefined,
            platform,
          )?.servers[PRODUCT_IDENTITY.mcpServerKey];
          const remaining = effectiveClientConfiguration(
            remainingLayers,
            undefined,
            platform,
          )?.servers[PRODUCT_IDENTITY.mcpServerKey];
          const altersEffectiveRegistration =
            clientRegistrationOwnership(selected, client) === "owned"
              ? remaining !== undefined
              : !isDeepStrictEqual(selected, remaining);
          const overriding =
            inline?.path !== undefined &&
            inlineRegistrationOrigins(client).length > 0
              ? inline.path
              : undefined;
          if (client.format === "mimo_code" && remaining === undefined) {
            const imported = await readApplicableMimoCodeClaudeImport(
              client,
              process.cwd(),
              platform,
              resources,
            );
            if (!imported.ok)
              return item(client.name, "failed", imported.error.detail);
            const homeImported = await readMimoCodeClaudeImport(
              client.claudeImportPaths ?? [],
              resources,
            );
            if (!homeImported.ok)
              return item(client.name, "failed", homeImported.error.detail);
            const project = await readMimoCodeProjectRegistration(
              client,
              process.cwd(),
              platform,
              resources,
            );
            if (!project.ok)
              return item(client.name, "failed", project.error.detail);
            const overridePaths = new Set(
              client.openCodeUserOverridePaths ?? [],
            );
            const surviving = (override: boolean) =>
              remainingLayers.filter(
                ({ sourcePath }) =>
                  sourcePath !== undefined &&
                  overridePaths.has(sourcePath) === override,
              );
            const inlineLayers = remainingLayers.filter(
              ({ sourcePath }) => sourcePath === undefined,
            );
            const projectDocument =
              project.value === undefined
                ? []
                : [mimoCodeNormalizedEntryDocument(project.value.entry)];
            const exposedIn = (
              documents: readonly ClientConfigurationDocument[],
            ): boolean => {
              const merged = mergeClientConfigurationDocuments(
                documents,
                platform,
              );
              const entry =
                merged === undefined
                  ? undefined
                  : effectiveClientServer(
                      merged,
                      PRODUCT_IDENTITY.mcpServerKey,
                    );
              return (
                enabledRegistration(entry) &&
                !(
                  typeof entry === "object" &&
                  entry !== null &&
                  "disabled" in entry &&
                  entry.disabled === true
                )
              );
            };
            const exposed = [imported.value, homeImported.value].find(
              (candidate) => {
                if (candidate === undefined) return false;
                const importDocument = mimoCodeClaudeImportDocument(candidate);
                const importIsHome = (client.claudeImportPaths ?? []).includes(
                  candidate.path,
                );
                const projectEntry = project.value?.entry;
                const projectLauncherSupersedes =
                  isRecord(projectEntry) &&
                  ((Object.hasOwn(projectEntry, "command") &&
                    !isDeepStrictEqual(
                      projectEntry.command,
                      candidate.entry.command,
                    )) ||
                    (Object.hasOwn(projectEntry, "url") &&
                      !isDeepStrictEqual(
                        projectEntry.url,
                        candidate.entry.url,
                      )));
                if (!importIsHome)
                  return (
                    !projectLauncherSupersedes &&
                    exposedIn([
                      ...surviving(false),
                      importDocument,
                      ...projectDocument,
                      ...surviving(true),
                      ...inlineLayers,
                    ])
                  );
                return (
                  exposedIn([
                    importDocument,
                    ...surviving(false),
                    ...surviving(true),
                    ...inlineLayers,
                  ]) ||
                  (!projectLauncherSupersedes &&
                    exposedIn([
                      importDocument,
                      ...surviving(false),
                      ...projectDocument,
                      ...surviving(true),
                      ...inlineLayers,
                    ]))
                );
              },
            );
            if (exposed !== undefined)
              return item(
                client.name,
                "failed",
                `Removing REA's native MiMo Code registration would expose the "${PRODUCT_IDENTITY.mcpServerKey}" registration MiMo Code imports from Claude Code settings in ${exposed.path}, which REA does not edit, so it would stay in effect; no change was made. Remove that registration from ${exposed.path}, then rerun uninstall.`,
              );
          }
          if (altersEffectiveRegistration)
            return item(
              client.name,
              "failed",
              overriding !== undefined
                ? `${overriding} sets REA's ${PRODUCT_IDENTITY.mcpServerKey} registration and REA does not edit it, so it stays in effect; no change was made. Remove the ${PRODUCT_IDENTITY.mcpServerKey} server from ${overriding}, then rerun uninstall.${inlineCaution(client)}`
                : client.format === "opencode"
                  ? "Removing REA's registration would activate or change an unowned OpenCode registration in another configuration layer, including a possible V1 fallback; no change was made. Remove or replace that registration manually, then rerun uninstall."
                  : client.format === "mimo_code"
                    ? "Removing REA's registration would activate or change an unowned MiMo Code registration in another configuration layer; no change was made. Remove or replace that registration manually, then rerun uninstall."
                    : `Removing REA's registration would activate or change a registration that another Kilo configuration layer${inline === undefined ? "" : ` or ${inline.origin}, which REA does not edit,`} keeps in effect; no change was made. Remove or replace that registration manually, then rerun uninstall.`,
            );
        }
        if (client.readOnlyLowerLayers === true && removal.value.removeNative) {
          const lower = await lowerLayerRegistration(
            client,
            ownershipEstablished,
          );
          if (lower.kind === "item") return lower.item;
          if (enabledRegistration(lower.entry))
            return item(
              client.name,
              "failed",
              "A read-only configuration layer REA does not change also defines an enabled REA registration, which would stay in effect after removal; no change was made. Remove that registration with its owner, then rerun uninstall.",
            );
        }
        if (
          !removal.value.removeNative &&
          removal.value.legacyPath === undefined
        )
          return undefined;
        preflightOwnedClients.add(client);
        const blocker = clientWriteBlocker(client);
        return blocker === undefined
          ? undefined
          : item(client.name, "failed", blocker);
      }),
    removeClient: (client) =>
      configurationOperations.run(async () => {
        const project = projectTargets.get(client);
        if (project?.kind === "issue") return project.item;
        const result =
          retainedLowerOnly.get(client) ??
          (await removeClient(
            client,
            fileSystem,
            resources,
            platform,
            () => clientWriteBlocker(client),
            preflightOwnedClients.has(client),
            project?.plan,
          ));
        if (result.status === "removed")
          project?.plan.pending.delete(client.configPath);
        return result;
      }),
    inspectSkill: async () => {
      if (projectDirectory !== undefined) return undefined;
      const selection = selectSkillDestinations();
      if (!selection.ok) return selection.error;
      const owned: string[] = [];
      for (const destination of selection.value) {
        const inspected = await inspectManagedSkill(
          destination.path,
          destination.client,
          fileSystem,
        );
        if (inspected?.status === "failed") return inspected;
        if (inspected !== undefined) continue;
        const blocker = skillWriteBlocker(destination.path);
        if (blocker !== undefined) return item("skill", "failed", blocker);
        owned.push(destination.path);
      }
      ownedSkillPaths = owned;
      return undefined;
    },
    plannedRemovals: (clients) => ({
      clients: clients.filter(
        (client) =>
          preflightOwnedClients.has(client) ||
          projectTargets.get(client)?.kind === "planned",
      ),
      skills: ownedSkillPaths,
    }),
    removeSkill: async () => {
      if (projectDirectory !== undefined)
        return item(
          "skill",
          "skipped",
          "Project uninstall does not select skills.",
        );
      const selection = selectSkillDestinations();
      return selection.ok
        ? removeManagedSkills(selection.value, fileSystem, skillWriteBlocker)
        : selection.error;
    },
    purgeData: () =>
      projectDirectory === undefined
        ? purgeSelectedData(home, environment, platform, fileSystem)
        : Promise.resolve([]),
    close: async () => {
      try {
        await configurationOperations.close();
        await resources.close();
        return undefined;
      } catch (cause: unknown) {
        return uninstallCleanupError(cause);
      }
    },
  };
};

type ClientConfigurationRead =
  | { readonly kind: "item"; readonly item: UninstallItem }
  | {
      readonly kind: "configuration";
      readonly transactionPath: string;
      readonly original: string;
      readonly parsed: ClientConfigurationDocument;
    };

const readClientConfigurationText = async (
  client: UninstallClient,
  transactionPath: string,
  io: {
    readonly fileSystem: UninstallFileSystem;
    readonly resources: ArtifactResourceScope;
    readonly configurationFailure: (detail: string) => ClientConfigurationRead;
  },
): Promise<string | ClientConfigurationRead> => {
  try {
    return await io.fileSystem.readText(transactionPath);
  } catch (cause: unknown) {
    if (isClientConfigurationCleanupFailure(cause)) {
      const cleanup = await retryClientConfigurationCleanup(
        cause,
        io.resources,
      );
      const detail =
        cleanup.primary instanceof InvalidUtf8FileError
          ? "Configuration is not valid UTF-8 and was not changed; its resources could not be released. Repair it, then rerun uninstall."
          : "Configuration could not be read or its resources could not be released. Check file permissions, then rerun uninstall.";
      if (cleanup.cleanup !== undefined)
        return itemRead(item(client.name, "failed", detail));
      const completed: unknown =
        cause.outcome.kind === "completed" ? cause.outcome.value : undefined;
      if (typeof completed !== "string") return io.configurationFailure(detail);
      return completed;
    }
    return isEnoentError(cause)
      ? itemRead(item(client.name, "skipped", "Configuration does not exist."))
      : io.configurationFailure(
          cause instanceof InvalidUtf8FileError
            ? "Configuration is not valid UTF-8 and was not changed. Repair it, then rerun uninstall."
            : "Configuration could not be read. Check file permissions, then rerun uninstall.",
        );
  }
};

const readClientConfiguration = async (
  client: UninstallClient,
  fileSystem: UninstallFileSystem,
  resources: ArtifactResourceScope,
  ownershipEstablished: boolean,
  access: "write_target" | "read_only" = "write_target",
): Promise<ClientConfigurationRead> => {
  const applicabilityUnverified =
    client.applicability === "unverified" && !ownershipEstablished;
  const configurationFailure = (detail: string): ClientConfigurationRead =>
    itemRead(
      item(
        client.name,
        applicabilityUnverified ? "retained" : "failed",
        applicabilityUnverified
          ? `Product applicability could not be established. Shared configuration was retained without blocking other REA removals. ${detail}`
          : detail,
      ),
    );
  if (client.configPathError !== undefined)
    return configurationFailure(client.configPathError);
  const format = client.documentFormat ?? client.format;
  if (format === "unsupported")
    return itemRead(
      item(
        client.name,
        "skipped",
        manualRegistrationRemediation(client.name) ??
          "This client has no documented local MCP configuration boundary.",
      ),
    );
  const resolved =
    access === "read_only"
      ? client.configPath
      : await resolveUninstallConfigPath(client, fileSystem);
  if (typeof resolved !== "string")
    return resolved.status === "failed"
      ? configurationFailure(resolved.detail)
      : itemRead(resolved);
  const transactionPath = resolved;
  const original = await readClientConfigurationText(client, transactionPath, {
    fileSystem,
    resources,
    configurationFailure,
  });
  if (typeof original !== "string") return original;
  const parsed = parseClientConfiguration(original, format, "preserve");
  if (parsed.ok)
    return {
      kind: "configuration",
      transactionPath,
      original,
      parsed: parsed.value,
    };
  return configurationFailure(
    parsed.error.kind === "shape" || parsed.error.kind === "document"
      ? `Configuration was not changed: ${parsed.error.detail}. Repair it, then rerun uninstall.`
      : format === undefined
        ? "This client's configuration syntax is unknown, so its configuration was not changed."
        : `Configuration is not valid ${clientConfigurationSyntaxName(format)} and was not changed. Repair it, then rerun uninstall.`,
  );
};

const itemRead = (result: UninstallItem): ClientConfigurationRead => ({
  kind: "item",
  item: result,
});

type ProjectUninstallTarget =
  | { readonly kind: "planned"; readonly plan: ProjectUninstallPlan }
  | { readonly kind: "issue"; readonly item: UninstallItem };

type ProjectConfigurationRead = Extract<
  ClientConfigurationRead,
  { kind: "configuration" }
>;

interface ProjectRemovalFile {
  readonly client: UninstallClient;
  readonly original: string;
  readonly transactionPath: string;
  readonly originalDocument: ClientConfigurationDocument;
  readonly candidate: ClientConfigurationDocument;
}

interface ProjectUninstallPlan {
  readonly directory: string;
  readonly userClient: SetupClient;
  readonly pending: Map<string, ProjectRemovalFile>;
}

const resolveProjectUninstallDirectory = async (
  path: string,
): Promise<Result<string, ConfigurationError>> => {
  try {
    const directory = await realpath(path);
    if ((await lstat(directory)).isDirectory()) return ok(directory);
  } catch (cause: unknown) {
    return err(
      new ConfigurationError(
        `Could not resolve the selected project directory ${path}. Select an existing directory before running uninstall.`,
        { cause },
      ),
    );
  }
  return err(
    new ConfigurationError(`The selected project ${path} is not a directory.`),
  );
};

const resolveProjectUninstallClients = async (
  supported: readonly SetupClient[],
  directory: string,
  targets: WeakMap<UninstallClient, ProjectUninstallTarget>,
  fileSystem: UninstallFileSystem,
  resources: ArtifactResourceScope,
  platform: NodeJS.Platform,
): Promise<readonly UninstallClient[]> => {
  const selected: UninstallClient[] = [];
  for (const userClient of supported) {
    const reportIssue = (path: string, detail: string) => {
      const documentFormat = projectDocumentFormat(userClient);
      const client = {
        ...userClient,
        configPath: path,
        ...(documentFormat === undefined ? {} : { documentFormat }),
      };
      selected.push(client);
      targets.set(client, {
        kind: "issue",
        item: item(client.name, "failed", detail),
      });
    };
    const paths = clientProjectConfigurationPaths(
      userClient,
      directory,
      platform,
      "uninstall",
    );
    if (!paths.ok) {
      reportIssue(paths.error.path, paths.error.detail);
      continue;
    }
    const localPaths = new Set(
      paths.value.filter((path) =>
        withinLexicalDirectory(path, directory, platform),
      ),
    );
    const exists = await Promise.all(
      [...localPaths].map(async (path) => {
        try {
          await lstat(path);
          return true;
        } catch (cause: unknown) {
          return !isMissingPathError(cause);
        }
      }),
    );
    if (!exists.includes(true)) continue;
    const observed = await readEffectiveClientRegistrationConfiguration(
      userClient,
      resources,
      platform,
      { projectDirectory: directory, mode: "ownership" },
    );
    if (!observed.ok) {
      reportIssue(observed.error.path, observed.error.detail);
      continue;
    }
    const configuration = observed.value;
    if (configuration.projectInspection === "untrusted") {
      reportIssue(
        appendCallerPath(directory, ".pi/mcp.json", platform),
        "Pi has not admitted this project's configuration. Verify the Pi project trust decision before removing the registration.",
      );
      continue;
    }
    for (const { path, source } of configuration.projectUserAliases ?? []) {
      if (!localPaths.has(path)) continue;
      const removal = ownedRegistrationRemoval(source, userClient);
      if (!removal.removeNative && removal.legacyPath === undefined) continue;
      reportIssue(
        path,
        `The selected project configuration at ${path} aliases user configuration. No change was made.`,
      );
    }
    const plan: ProjectUninstallPlan = {
      directory,
      userClient,
      pending: new Map(),
    };
    for (const source of configuration.projectSources ?? []) {
      const path = source.sourcePath;
      if (!localPaths.has(path) || !registrationPresent(source)) continue;
      const documentFormat = projectDocumentFormat(userClient);
      const client = {
        ...userClient,
        configPath: path,
        ...(documentFormat === undefined ? {} : { documentFormat }),
      };
      selected.push(client);
      const prepared = await prepareProjectRemoval(
        plan,
        client,
        fileSystem,
        resources,
        platform,
      );
      if (prepared.ok) {
        plan.pending.set(path, prepared.value);
        targets.set(client, { kind: "planned", plan });
      } else targets.set(client, { kind: "issue", item: prepared.error });
    }
    const first = plan.pending.values().next().value;
    if (first !== undefined) {
      const issue = await verifyProjectFallback(plan, resources, platform);
      if (issue !== undefined)
        targets.set(first.client, { kind: "issue", item: issue });
    }
  }
  return selected;
};

const prepareProjectRemoval = async (
  plan: ProjectUninstallPlan,
  client: UninstallClient,
  fileSystem: UninstallFileSystem,
  resources: ArtifactResourceScope,
  platform: NodeJS.Platform,
): Promise<Result<ProjectRemovalFile, UninstallItem>> => {
  const read = await readClientConfiguration(
    client,
    fileSystem,
    resources,
    false,
  );
  if (read.kind === "item") return err(read.item);
  const removal = clientRegistrationRemoval(read.parsed, read.original, client);
  if (!removal.ok)
    return err(item(client.name, "failed", removal.error.detail));
  if (!removal.value.removeNative && removal.value.legacyPath === undefined)
    return err(retainedRegistration(client.name, removal.value));
  if (
    [...plan.pending.values()].some(
      (file) => file.transactionPath === read.transactionPath,
    )
  )
    return err(
      item(
        client.name,
        "failed",
        `Multiple selected configuration paths alias ${read.transactionPath}. Keep only one project configuration path to that file, then rerun uninstall.`,
      ),
    );
  const blocker = await verifyProjectWriteTarget(
    plan,
    client,
    read.transactionPath,
    platform,
  );
  if (blocker !== undefined) return err(blocker);
  return ok({
    client,
    original: read.original,
    transactionPath: read.transactionPath,
    originalDocument: read.parsed,
    candidate: registrationRemovalDocument(
      read.parsed,
      removal.value,
      platform,
    ),
  });
};

const verifyProjectWriteTarget = async (
  project: ProjectUninstallPlan,
  client: UninstallClient,
  transactionPath: string,
  platform: NodeJS.Platform,
): Promise<UninstallItem | undefined> => {
  const failed = (detail: string) => item(client.name, "failed", detail);
  if (!withinLexicalDirectory(transactionPath, project.directory, platform))
    return failed(
      `The selected configuration resolves outside the project directory: ${transactionPath}. No change was made.`,
    );
  try {
    const backupDirectory = await realpath(dirname(client.configPath));
    if (!withinLexicalDirectory(backupDirectory, project.directory, platform))
      return failed(
        `The configuration backup would be outside the selected project directory: ${backupDirectory}. No change was made.`,
      );
  } catch {
    return failed(
      "Could not verify the configuration backup location. No change was made.",
    );
  }
  for (const path of project.userClient.configPaths ?? [
    project.userClient.configPath,
  ]) {
    try {
      if ((await realpath(path)) === transactionPath)
        return failed(
          `The selected project configuration aliases the user configuration at ${path}. No change was made.`,
        );
    } catch (cause: unknown) {
      if (!isEnoentError(cause))
        return failed(
          `Could not verify the user configuration at ${path}. No change was made.`,
        );
    }
  }
  return undefined;
};

const verifyProjectFallback = async (
  project: ProjectUninstallPlan,
  resources: ArtifactResourceScope,
  platform: NodeJS.Platform,
): Promise<UninstallItem | undefined> => {
  const failed = (detail: string) =>
    item(project.userClient.name, "failed", detail);
  const observed = await readEffectiveClientRegistrationConfiguration(
    project.userClient,
    resources,
    platform,
    {
      projectDirectory: project.directory,
      mode: "ownership",
      candidates: [...project.pending.values()].map(
        ({ client, originalDocument, candidate }) => ({
          path: client.configPath,
          original: originalDocument,
          replacement: candidate,
        }),
      ),
    },
  );
  if (!observed.ok) return failed(observed.error.detail);
  if (observed.value.projectInspection === "untrusted")
    return failed(
      "Pi project trust could not be established for removal. No change was made.",
    );
  const {
    document,
    configPath,
    environmentError,
    preservesOriginalRegistration,
  } = observed.value;
  const remaining =
    document === undefined
      ? undefined
      : effectiveClientServer(document, PRODUCT_IDENTITY.mcpServerKey);
  if (
    remaining !== undefined &&
    preservesOriginalRegistration === true &&
    clientRegistrationOwnership(remaining, project.userClient) !== "owned"
  )
    return undefined;
  if (document !== undefined && remaining !== undefined) {
    const activation = parseClientRegistrationActivation(
      remaining,
      project.userClient,
      document,
    );
    if (activation.ok && activation.value === "disabled") return undefined;
  }
  if (environmentError !== undefined) return failed(environmentError.detail);
  if (remaining === undefined) return undefined;
  return failed(
    `Removing this registration would leave another or unresolved REA registration at ${configPath}. No change was made. Review that registration, then rerun uninstall.`,
  );
};

const verifyProjectRemoval = async (
  project: ProjectUninstallPlan,
  client: UninstallClient,
  current: ProjectConfigurationRead,
  fileSystem: UninstallFileSystem,
  resources: ArtifactResourceScope,
  platform: NodeJS.Platform,
): Promise<UninstallItem | undefined> => {
  const target = await verifyProjectWriteTarget(
    project,
    client,
    current.transactionPath,
    platform,
  );
  if (target !== undefined) return target;
  for (const planned of project.pending.values()) {
    const read =
      planned.client === client
        ? current
        : await readClientConfiguration(
            planned.client,
            fileSystem,
            resources,
            false,
          );
    if (
      read.kind !== "configuration" ||
      read.transactionPath !== planned.transactionPath ||
      read.original !== planned.original
    )
      return item(
        client.name,
        "failed",
        `Project configuration ${planned.client.configPath} changed or could not be verified since preflight. Review the current configuration, then rerun uninstall.`,
      );
  }
  return verifyProjectFallback(project, resources, platform);
};

const backupClientConfiguration = async (
  client: SetupClient,
  transactionPath: string,
  original: string,
  options: RecoveryBackupPreservationOptions,
): Promise<string | UninstallItem> => {
  const failed = (detail: string) =>
    item(
      client.name,
      "failed",
      `Configuration could not be backed up, so no change was made. ${detail}`,
    );
  try {
    const preserved =
      client.privateProfile === undefined
        ? await preserveCurrentRecoveryBackup(
            `${client.configPath}.rea.backup`,
            transactionPath,
            original,
            options,
          )
        : await preservePrivateRecoveryBackup(
            `${client.configPath}.rea.backup`,
            transactionPath,
            original,
            options.resources,
          );
    if (preserved.ok) return preserved.value;
    if (preserved.error.kind === "occupied")
      return failed(
        `${preserved.error.detail}. Move that file aside, then rerun uninstall.`,
      );
  } catch (cause: unknown) {
    if (!(cause instanceof RegularFileCleanupFailure)) throw cause;
  }
  return failed("Check file permissions, then rerun uninstall.");
};

const removeClient = async (
  client: UninstallClient,
  fileSystem: UninstallFileSystem,
  resources: ArtifactResourceScope,
  platform: NodeJS.Platform,
  writeBlocker?: () => string | undefined,
  preflightOwned = false,
  project?: ProjectUninstallPlan,
): Promise<UninstallItem> => {
  const read = await readClientConfiguration(
    client,
    fileSystem,
    resources,
    preflightOwned,
  );
  if (read.kind === "item")
    return project === undefined || read.item.status === "failed"
      ? read.item
      : item(
          client.name,
          "failed",
          `Project configuration ${client.configPath} could not be verified since preflight. Review the current configuration, then rerun uninstall.`,
        );
  if (project !== undefined) {
    const issue = await verifyProjectRemoval(
      project,
      client,
      read,
      fileSystem,
      resources,
      platform,
    );
    if (issue !== undefined) return issue;
  }
  const { transactionPath, original, parsed } = read;
  const name = PRODUCT_IDENTITY.mcpServerKey;
  if (
    parsed.dialect === "dsh" &&
    dshDocument(parsed.document).hasUnknownStructure
  )
    return item(
      client.name,
      "retained",
      "A Cordis expression may produce registration rows, so the patch was retained without changes.",
    );
  if (!registrationPresent(parsed))
    return item(client.name, "skipped", "REA registration is absent.");
  const removal = clientRegistrationRemoval(parsed, original, client);
  if (!removal.ok) return item(client.name, "failed", removal.error.detail);
  const { removeNative, legacyPath } = removal.value;
  const removeLegacy = legacyPath !== undefined;
  if (!removeNative && !removeLegacy)
    return retainedRegistration(client.name, removal.value);
  const blocker = writeBlocker?.();
  if (blocker !== undefined) return item(client.name, "failed", blocker);
  const candidate = registrationRemovalDocument(
    parsed,
    removal.value,
    platform,
  );
  const editedPaths = [
    ...(removeNative ? [clientServerPath(parsed, name)] : []),
    ...(legacyPath === undefined ? [] : [legacyPath]),
  ];
  const serialized = serializeClientConfiguration(
    candidate.document,
    client.format,
    original,
    editedPaths,
    { removeShadowedMembersAt: editedPaths },
  );
  if (!serialized.ok) {
    const failure = serialized.error;
    return item(
      client.name,
      "failed",
      failure.kind === "shadowed_member"
        ? `Configuration repeats the member at ${JSON.stringify(failure.path)}; removing the registration the client reads would activate an earlier duplicate, so no change was made. Remove the duplicate members manually, then rerun uninstall.`
        : failure.kind === "document"
          ? `Configuration could not be updated, so no change was made. ${failure.detail}.`
          : "Configuration could not be updated, so no change was made. Repair the configuration, then rerun uninstall.",
    );
  }
  const backupPath = await backupClientConfiguration(
    client,
    transactionPath,
    original,
    {
      copy: (source, destination) => fileSystem.copy(source, destination),
      resources,
    },
  );
  if (typeof backupPath !== "string") return backupPath;
  const manualRecovery = () =>
    item(
      client.name,
      "failed",
      `Configuration could not be updated or restored. Restore the backup at ${backupPath} manually, then rerun uninstall.`,
    );
  let publication: Awaited<
    ReturnType<UninstallFileSystem["publishConfiguration"]>
  >;
  try {
    publication = await fileSystem.publishConfiguration(
      transactionPath,
      serialized.value,
      original,
    );
  } catch (cause: unknown) {
    if (isClientConfigurationCleanupFailure(cause))
      await retryClientConfigurationCleanup(cause, resources);
    return manualRecovery();
  }
  const verifyRemoval = async (): Promise<UninstallItem> => {
    try {
      const text = await fileSystem.readText(publication.path);
      await publication.assertCurrent(text);
      // Readback uses the removal policy: a Muse document that keeps both tables
      // after the owned row is gone must not be refused here, or a completed
      // removal would be rolled back. The document format follows the one the
      // registration selected.
      const parsed = parseClientConfiguration(
        text,
        client.documentFormat ?? client.format,
        "preserve",
      );
      if (parsed.ok) {
        const readback = parsed.value;
        if (
          !(removeNative && Object.hasOwn(readback.servers, name)) &&
          !(
            readback.dialect === "dsh" &&
            dshDocument(readback.document).carriesEntry
          ) &&
          !(
            removeLegacy && legacyClientServerPath(readback, name) !== undefined
          )
        )
          return item(
            client.name,
            "removed",
            `Removed registration from ${client.configPath}.`,
          );
      }
    } catch (cause: unknown) {
      if (isClientConfigurationCleanupFailure(cause))
        await retryClientConfigurationCleanup(cause, resources);
    }
    try {
      await publication.restore(original);
    } catch {
      return manualRecovery();
    }
    return item(
      client.name,
      "failed",
      `Configuration could not be updated. The original was restored and its backup at ${backupPath} was retained. Repair the configuration or restore that backup, then rerun uninstall.`,
    );
  };
  let completed: UninstallItem | undefined;
  try {
    return await publication.verify(async () => {
      completed = await verifyRemoval();
      return completed;
    });
  } catch (cause: unknown) {
    if (isClientConfigurationCleanupFailure(cause))
      await retryClientConfigurationCleanup(cause, resources);
    const detail =
      completed === undefined
        ? "Configuration verification or resource cleanup failed."
        : `${completed.detail} Configuration publication cleanup failed.`;
    const recovery =
      completed?.status === "failed"
        ? ""
        : ` The backup at ${backupPath} was retained. Check the configuration and rerun uninstall.`;
    return item(client.name, "failed", `${detail}${recovery}`);
  }
};
