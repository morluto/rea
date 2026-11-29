import { posix, win32 } from "node:path";

import { HOST_PLATFORM } from "../platform/HostPlatform.js";

import { ok, type Result } from "../domain/result.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { isRecord } from "../kernel/isRecord.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import type { ClientConfigurationDocument } from "./ClientConfigurationDocument.js";
import { clientConfigurationValuesEqual } from "./ClientConfigurationValues.js";
import {
  launchedRegistrationEntry,
  readConfigurationFile,
  type ClientConfigurationFileError,
} from "./ClientConfigurationFiles.js";
import type { SetupClient } from "./SupportedClients.js";

const serverKey = PRODUCT_IDENTITY.mcpServerKey;

/** A higher layer that doctor should report instead of the user row. */
export interface LiveRegistrationLayer {
  readonly path: string;
  readonly project: boolean;
  readonly document: ClientConfigurationDocument;
}

/**
 * The user row is not what the client loads. `live` is the layer that does,
 * when that layer still defines `rea`.
 */
export interface RegistrationOverride {
  readonly block: string;
  readonly live?: LiveRegistrationLayer;
}

/** Read higher-priority client layers. Absent files leave the user row in place. */
export const readRegistrationOverride = async (
  client: SetupClient,
  userDocument: ClientConfigurationDocument | undefined,
  desiredRegistration: unknown,
  resources: ArtifactResourceScope | undefined,
): Promise<
  Result<RegistrationOverride | undefined, ClientConfigurationFileError>
> => {
  if (client.mastraSettings?.mcpDisabled === true)
    return ok({
      block:
        "MASTRACODE_DISABLE_MCP is set, so Mastra Code loads no MCP servers. REA does not edit that process environment.",
    });
  const qwen = await readQwenOverride(
    client,
    userDocument,
    desiredRegistration,
    resources,
  );
  if (!qwen.ok || qwen.value !== undefined) return qwen;
  const claude = await readClaudeOverride(
    client,
    userDocument,
    desiredRegistration,
    resources,
  );
  if (!claude.ok || claude.value !== undefined) return claude;
  const mastra = await readProjectServerOverride(
    client.mastraSettings === undefined
      ? []
      : client.mastraSettings.projectPaths,
    "json",
    userDocument,
    desiredRegistration,
    client.mastraSettings?.platform,
    resources,
    (path) =>
      `Mastra Code mcpServers.${serverKey} in ${path} overrides the user registration. REA does not modify project MCP configuration.`,
  );
  if (!mastra.ok || mastra.value !== undefined) return mastra;
  const antigravity = await readProjectServerOverride(
    client.antigravityProject === undefined
      ? []
      : [client.antigravityProject.path],
    "json",
    userDocument,
    desiredRegistration,
    client.antigravityProject?.platform,
    resources,
    (path) =>
      `Antigravity mcpServers.${serverKey} in ${path} overrides the user registration. REA does not modify that workspace file.`,
  );
  if (!antigravity.ok || antigravity.value !== undefined) return antigravity;
  return readCodexOverride(
    client,
    userDocument,
    desiredRegistration,
    resources,
  );
};

const readOptionalDocument = async (
  path: string,
  format: "json" | "toml",
  resources: ArtifactResourceScope | undefined,
) => readConfigurationFile(path, format, resources);

const baselineEntry = (
  userDocument: ClientConfigurationDocument | undefined,
  desiredRegistration: unknown,
): unknown =>
  desiredRegistration !== undefined
    ? desiredRegistration
    : userDocument?.servers[serverKey];

const entryDiffers = (
  entry: unknown,
  baseline: unknown,
  environmentKey: string,
  platform: NodeJS.Platform,
): boolean =>
  !clientConfigurationValuesEqual(
    launchedRegistrationEntry(entry, environmentKey, platform),
    launchedRegistrationEntry(baseline, environmentKey, platform),
  );

const liveOverride = (
  path: string,
  document: ClientConfigurationDocument,
  baseline: unknown,
  platform: NodeJS.Platform,
  project: boolean,
  block: string,
): RegistrationOverride | undefined => {
  if (!Object.hasOwn(document.servers, serverKey)) return undefined;
  if (
    !entryDiffers(
      document.servers[serverKey],
      baseline,
      document.environmentKey,
      platform,
    )
  )
    return undefined;
  return { block, live: { path, project, document } };
};

const globMatch = (pattern: string, name: string): boolean => {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".");
  return new RegExp(`^${source}$`, "u").test(name);
};

const excludedPatterns = (
  document: ClientConfigurationDocument | undefined,
): readonly string[] => {
  const mcp = document?.document.mcp;
  if (!isRecord(mcp) || !Array.isArray(mcp.excluded)) return [];
  return mcp.excluded.filter(
    (item): item is string => typeof item === "string",
  );
};

const readQwenOverride = async (
  client: SetupClient,
  userDocument: ClientConfigurationDocument | undefined,
  desiredRegistration: unknown,
  resources: ArtifactResourceScope | undefined,
): Promise<
  Result<RegistrationOverride | undefined, ClientConfigurationFileError>
> => {
  const settings = client.qwenSettings;
  if (settings === undefined) return ok(undefined);
  const baseline = baselineEntry(userDocument, desiredRegistration);
  const layers: {
    readonly path: string;
    readonly document: ClientConfigurationDocument | undefined;
  }[] = [];
  for (const path of [
    settings.defaultsPath,
    settings.projectPath,
    settings.systemPath,
  ]) {
    const read = await readOptionalDocument(path, "json", resources);
    if (!read.ok) return read;
    layers.push({ path, document: read.value });
  }
  const ordered = [
    layers[0],
    { path: client.configPath, document: userDocument },
    layers[1],
    layers[2],
  ];
  const excluding = ordered.findLast(
    (layer) =>
      layer?.document !== undefined &&
      excludedPatterns(layer.document).some((pattern) =>
        globMatch(pattern, serverKey),
      ),
  );
  if (excluding?.path !== undefined)
    return ok({
      block: `Qwen mcp.excluded blocks ${serverKey} in ${excluding.path}. REA does not modify system or project settings.`,
    });
  let winner: RegistrationOverride | undefined;
  for (const layer of ordered) {
    if (layer?.document === undefined || layer.path === client.configPath)
      continue;
    if (!Object.hasOwn(layer.document.servers, serverKey)) continue;
    winner = liveOverride(
      layer.path,
      layer.document,
      baseline,
      settings.platform,
      layer.path === settings.projectPath,
      `Qwen mcpServers.${serverKey} in ${layer.path} overrides the user registration. REA does not modify that file.`,
    );
  }
  return ok(winner);
};

const deniesRea = (document: Record<string, unknown>): boolean => {
  const denied = document.deniedMcpServers;
  return (
    Array.isArray(denied) &&
    denied.some((entry) => isRecord(entry) && entry.serverName === serverKey)
  );
};

const withServer = (
  document: ClientConfigurationDocument,
  entry: unknown,
): ClientConfigurationDocument => ({
  ...document,
  servers: { ...document.servers, [serverKey]: entry },
});

const readClaudeOverride = async (
  client: SetupClient,
  userDocument: ClientConfigurationDocument | undefined,
  desiredRegistration: unknown,
  resources: ArtifactResourceScope | undefined,
): Promise<
  Result<RegistrationOverride | undefined, ClientConfigurationFileError>
> => {
  const settings = client.claudeManagedSettings;
  if (settings === undefined) return ok(undefined);
  const managedFile = await readOptionalDocument(
    settings.managedMcpPath,
    "json",
    resources,
  );
  if (!managedFile.ok) return managedFile;
  const managedSettings = await readOptionalDocument(
    settings.managedSettingsPath,
    "json",
    resources,
  );
  if (!managedSettings.ok) return managedSettings;
  const baseline = baselineEntry(userDocument, desiredRegistration);
  const platform = settings.platform;
  const settingsDocument = managedSettings.value;
  if (settingsDocument !== undefined && deniesRea(settingsDocument.document))
    return ok({
      block: `Claude Code deniedMcpServers blocks ${serverKey} in ${settings.managedSettingsPath}. REA does not modify managed settings.`,
    });
  const provided = settingsDocument?.document.managedMcpServers;
  const providedEntry =
    isRecord(provided) && Object.hasOwn(provided, serverKey)
      ? provided[serverKey]
      : undefined;
  if (managedFile.value !== undefined) {
    const exclusive = managedFile.value;
    const fileEntry = Object.hasOwn(exclusive.servers, serverKey)
      ? exclusive.servers[serverKey]
      : providedEntry;
    if (fileEntry === undefined)
      return ok({
        block: `Claude Code managed-mcp.json at ${settings.managedMcpPath} has exclusive control and does not load the user registration. REA does not modify managed MCP configuration.`,
      });
    const document =
      fileEntry === exclusive.servers[serverKey]
        ? exclusive
        : withServer(exclusive, fileEntry);
    const replaced = entryDiffers(
      fileEntry,
      baseline,
      document.environmentKey,
      platform,
    );
    return ok({
      block: replaced
        ? `Claude Code loads ${serverKey} from ${settings.managedMcpPath}, which replaces the user registration. REA does not modify that file.`
        : `Claude Code managed-mcp.json at ${settings.managedMcpPath} has exclusive control. The user registration is not loaded. REA does not modify that file.`,
      live: { path: settings.managedMcpPath, project: false, document },
    });
  }
  if (providedEntry === undefined || settingsDocument === undefined)
    return ok(undefined);
  const document = withServer(settingsDocument, providedEntry);
  return ok(
    liveOverride(
      settings.managedSettingsPath,
      document,
      baseline,
      platform,
      false,
      `Claude Code managedMcpServers.${serverKey} in ${settings.managedSettingsPath} replaces the user registration. REA does not modify managed settings.`,
    ),
  );
};

const readProjectServerOverride = async (
  paths: readonly string[],
  format: "json",
  userDocument: ClientConfigurationDocument | undefined,
  desiredRegistration: unknown,
  platform: NodeJS.Platform | undefined,
  resources: ArtifactResourceScope | undefined,
  reason: (path: string) => string,
): Promise<
  Result<RegistrationOverride | undefined, ClientConfigurationFileError>
> => {
  if (paths.length === 0 || platform === undefined) return ok(undefined);
  const baseline = baselineEntry(userDocument, desiredRegistration);
  let winner: RegistrationOverride | undefined;
  for (const path of [...paths].reverse()) {
    const read = await readOptionalDocument(path, format, resources);
    if (!read.ok) return read;
    if (read.value === undefined) continue;
    if (!Object.hasOwn(read.value.servers, serverKey)) continue;
    winner = liveOverride(
      path,
      read.value,
      baseline,
      platform,
      true,
      reason(path),
    );
  }
  return ok(winner);
};

const pathApi = (platform: NodeJS.Platform) =>
  platform === "win32" ? win32 : posix;

const sameDirectory = (
  left: string,
  right: string,
  platform: NodeJS.Platform,
): boolean => {
  const api = pathApi(platform);
  const normalize = (value: string) => {
    const resolved = api.normalize(value).replace(/[\\/]+$/u, "");
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
};

const directoryIsTrusted = (
  directory: string,
  userDocument: ClientConfigurationDocument | undefined,
  platform: NodeJS.Platform,
): boolean => {
  const projects = userDocument?.document.projects;
  if (!isRecord(projects)) return false;
  return Object.entries(projects).some(
    ([path, value]) =>
      isRecord(value) &&
      value.trust_level === "trusted" &&
      sameDirectory(path, directory, platform),
  );
};

const ancestorDirectories = (
  start: string,
  platform: NodeJS.Platform,
): readonly string[] => {
  const api = pathApi(platform);
  const found: string[] = [];
  let current = start;
  for (;;) {
    found.push(current);
    const parent = api.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return found.reverse();
};

const readCodexOverride = async (
  client: SetupClient,
  userDocument: ClientConfigurationDocument | undefined,
  desiredRegistration: unknown,
  resources: ArtifactResourceScope | undefined,
): Promise<
  Result<RegistrationOverride | undefined, ClientConfigurationFileError>
> => {
  const project = client.codexProject;
  if (project === undefined || project.platform !== HOST_PLATFORM.platform)
    return ok(undefined);
  const baseline = baselineEntry(userDocument, desiredRegistration);
  let winner: RegistrationOverride | undefined;
  for (const directory of ancestorDirectories(
    project.directory,
    project.platform,
  )) {
    if (!directoryIsTrusted(directory, userDocument, project.platform))
      continue;
    const path = pathApi(project.platform).join(
      directory,
      ".codex",
      "config.toml",
    );
    const read = await readOptionalDocument(path, "toml", resources);
    if (!read.ok) return read;
    if (read.value === undefined) continue;
    if (!Object.hasOwn(read.value.servers, serverKey)) continue;
    winner = liveOverride(
      path,
      read.value,
      baseline,
      project.platform,
      true,
      `Codex mcp_servers.${serverKey} in ${path} overrides the user registration because that directory is trusted. REA does not modify project configuration.`,
    );
  }
  return ok(winner);
};
