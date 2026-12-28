import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { readOpenCodePolicyBlock } from "./OpenCodePolicy.js";
import {
  claudeCodeMcpBlock,
  readClaudeCodeMcpPolicy,
} from "./ClaudeCodeMcpPolicy.js";
import {
  qwenMcpRegistrationBlock,
  readQwenMcpSettings,
} from "./QwenMcpSettings.js";
import { realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { stripComments } from "jsonc-parser";
import { z } from "zod";
import { jsonRecordSchema } from "../domain/jsonRecord.js";
import { err, ok, type Result } from "../domain/result.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import { isEnoentError } from "./ClientConfigPath.js";
import { currentClientRegistrationCommand } from "./ClientRegistrationIdentity.js";
import {
  clientRegistrationEntry,
  effectiveClientServer,
  geminiServerPolicyBlock,
  parseGeminiMcpPolicy,
  type ClientConfigurationDocument,
} from "./ClientConfigurationDocument.js";
import {
  clientConfigurationRecordSchema,
  clientConfigurationValuesEqual,
} from "./ClientConfigurationValues.js";
import {
  launchedRegistrationEntry,
  readConfigurationFile,
  readConfigurationText,
  type ClientConfigurationFileError,
} from "./ClientConfigurationFiles.js";
import type { SetupClient } from "./SupportedClients.js";
import { readJunieLocationBlock } from "./JunieClientSettings.js";
import { mastracodeMcpDisabledPolicy } from "./MastraCodeSettings.js";
import { readVibeMcpPolicyBlock } from "./VibeClientSettings.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { isRecord } from "../kernel/isRecord.js";

type SettingsSource = { path: string; document: ClientConfigurationDocument };
const folderTrustSchema = z
  .object({
    security: z
      .object({
        folderTrust: z
          .object({ enabled: z.boolean().optional() })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
const trustRulesSchema = jsonRecordSchema(
  z.enum(["TRUST_FOLDER", "TRUST_PARENT", "DO_NOT_TRUST"]),
);
const sourceFailure = (
  path: string,
  cause: unknown,
): ClientConfigurationFileError => ({
  kind: "malformed",
  path,
  detail: `Gemini settings in ${path} are malformed: ${errorMessage(cause)}`,
});

const normalizedPath = (path: string, platform: NodeJS.Platform): string => {
  const absolute = resolve(path).replaceAll("\\", "/");
  return platform === "win32" || platform === "darwin"
    ? absolute.toLowerCase()
    : absolute;
};

const physicalPath = async (path: string, platform: NodeJS.Platform) =>
  normalizedPath(await realpath(path).catch(() => path), platform);

const workspaceTrusted = async (
  settings: NonNullable<SetupClient["geminiSettings"]>,
  sources: readonly SettingsSource[],
  resources?: ArtifactResourceScope,
): Promise<Result<boolean, ClientConfigurationFileError>> => {
  let enabled = true;
  for (const { path, document } of sources) {
    const parsed = folderTrustSchema.safeParse(document.document);
    if (!parsed.success) return err(sourceFailure(path, parsed.error));
    enabled = parsed.data.security?.folderTrust?.enabled ?? enabled;
  }
  if (settings.trustOverride !== undefined) return ok(settings.trustOverride);
  if (!enabled) return ok(true);
  const text = await readConfigurationText(
    settings.trustedFoldersPath,
    resources,
  );
  if (!text.ok) return text;
  if (text.value === undefined) return ok(false);
  let rules: ReadonlyMap<string, z.output<typeof trustRulesSchema>[string]>;
  try {
    const parsed = trustRulesSchema.parse(
      JSON.parse(stripComments(text.value)),
    );
    rules = new Map(
      Object.entries(parsed).map(([path, level]) => [
        normalizedPath(path, settings.platform),
        level,
      ]),
    );
  } catch (cause: unknown) {
    return err(sourceFailure(settings.trustedFoldersPath, cause));
  }
  const workspace = await physicalPath(
    settings.workspaceDirectory,
    settings.platform,
  );
  let longest = -1;
  let trusted = false;
  for (const [path, level] of rules) {
    const effective = await physicalPath(
      level === "TRUST_PARENT" ? dirname(path) : path,
      settings.platform,
    );
    if (
      (workspace === effective ||
        workspace.startsWith(
          effective.endsWith("/") ? effective : `${effective}/`,
        )) &&
      path.length > longest
    ) {
      longest = path.length;
      trusted = level !== "DO_NOT_TRUST";
    }
  }
  return ok(trusted);
};

const serverDisabled = async (
  path: string,
  resources?: ArtifactResourceScope,
): Promise<Result<boolean, ClientConfigurationFileError>> => {
  const text = await readConfigurationText(path, resources);
  if (!text.ok) return text;
  if (text.value === undefined) return ok(false);
  try {
    const servers = clientConfigurationRecordSchema.parse(
      JSON.parse(text.value),
    );
    const state = servers[PRODUCT_IDENTITY.mcpServerKey];
    return ok(isRecord(state) && !(state.enabled ?? true));
  } catch (cause: unknown) {
    return err(sourceFailure(path, cause));
  }
};

export const readClientPolicyBlock = async (
  client: SetupClient,
  userDocument: ClientConfigurationDocument | undefined,
  desiredRegistration?: unknown,
  resources?: ArtifactResourceScope,
  launcherEnvironment: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): Promise<Result<string | undefined, ClientConfigurationFileError>> => {
  if (client.claudeCodeManaged !== undefined) {
    const policy = await readClaudeCodeMcpPolicy(
      client.claudeCodeManaged,
      resources,
    );
    if (!policy.ok) return policy;
    return ok(
      claudeCodeMcpBlock(
        policy.value,
        desiredRegistration ??
          (userDocument === undefined
            ? undefined
            : effectiveClientServer(
                userDocument,
                PRODUCT_IDENTITY.mcpServerKey,
              )),
      )?.reason,
    );
  }
  if (client.qwenMcpSettings !== undefined) {
    const settings = await readQwenMcpSettings(
      client.qwenMcpSettings,
      userDocument,
      process.cwd(),
      resources,
    );
    return settings.ok
      ? ok(qwenMcpRegistrationBlock(settings.value))
      : settings;
  }
  if (client.junieSettings !== undefined)
    return readJunieLocationBlock(client.junieSettings, resources);
  if (client.name === "opencode")
    return readOpenCodePolicyBlock(client, platform, resources);
  if (client.name === "mastracode")
    return ok(mastracodeMcpDisabledPolicy(launcherEnvironment));
  if (client.name === "vibe")
    return readVibeMcpPolicyBlock(
      client.configPath,
      userDocument,
      launcherEnvironment,
    );
  if (client.name !== "gemini_cli" || client.geminiSettings === undefined)
    return ok(undefined);
  const settings = client.geminiSettings;
  const sources: SettingsSource[] = [];
  const higher: SettingsSource[] = [];
  for (const path of [
    settings.defaultsPath,
    client.configPath,
    settings.systemPath,
  ]) {
    const parsed =
      path === client.configPath
        ? ok(userDocument)
        : await readConfigurationFile(path, "json", resources);
    if (!parsed.ok) return parsed;
    if (parsed.value !== undefined)
      sources.push({ path, document: parsed.value });
  }
  const workspace = await physicalPath(
    settings.workspaceDirectory,
    settings.platform,
  );
  const home = await physicalPath(
    dirname(dirname(client.configPath)),
    settings.platform,
  );
  if (workspace !== home) {
    const path = resolve(
      settings.workspaceDirectory,
      ".gemini",
      "settings.json",
    );
    const present = await stat(path).then(
      () => ok(true),
      (cause: unknown) =>
        isEnoentError(cause)
          ? ok(false)
          : err({
              kind: "unreadable" as const,
              path,
              detail: `Configuration ${path} could not be read: ${errorMessage(cause)}`,
            }),
    );
    if (!present.ok) return present;
    const includeWorkspace = present.value
      ? await workspaceTrusted(settings, sources, resources)
      : ok(false);
    if (!includeWorkspace.ok) return includeWorkspace;
    if (includeWorkspace.value) {
      const document = await readConfigurationFile(path, "json", resources);
      if (!document.ok) return document;
      if (document.value !== undefined) {
        const source = { path, document: document.value };
        const systemIndex = sources.findIndex(
          (item) => item.path === settings.systemPath,
        );
        sources.splice(
          systemIndex < 0 ? sources.length : systemIndex,
          0,
          source,
        );
        higher.push(source);
      }
    }
  }
  const system = sources.find(({ path }) => path === settings.systemPath);
  if (system !== undefined) higher.push(system);
  const policies: ReturnType<typeof parseGeminiMcpPolicy>[] = [];
  for (const { path, document } of sources) {
    try {
      policies.push(parseGeminiMcpPolicy(document));
    } catch (cause: unknown) {
      return err(sourceFailure(path, cause));
    }
  }
  const policy = geminiServerPolicyBlock(
    policies,
    PRODUCT_IDENTITY.mcpServerKey,
  );
  if (policy !== undefined)
    return ok(
      `${policy} Settings sources: ${sources.map(({ path }) => path).join(", ")}.`,
    );
  const enablementPath = resolve(
    dirname(client.configPath),
    "mcp-server-enablement.json",
  );
  const disabled = await serverDisabled(enablementPath, resources);
  if (!disabled.ok) return disabled;
  if (disabled.value)
    return ok(
      `Gemini keeps the ${PRODUCT_IDENTITY.mcpServerKey} server disabled in ${enablementPath}. Run \`gemini mcp enable ${PRODUCT_IDENTITY.mcpServerKey}\`, or remove its entry from that file if Gemini reports that the server was not found. Then rerun setup.`,
    );
  const override = higher.findLast(({ document }) =>
    Object.hasOwn(document.servers, PRODUCT_IDENTITY.mcpServerKey),
  );
  const desired =
    desiredRegistration ??
    userDocument?.servers[PRODUCT_IDENTITY.mcpServerKey] ??
    clientRegistrationEntry("json", currentClientRegistrationCommand(), {});
  if (
    override !== undefined &&
    !clientConfigurationValuesEqual(
      launchedRegistrationEntry(
        override.document.servers[PRODUCT_IDENTITY.mcpServerKey],
        override.document.environmentKey,
        settings.platform,
      ),
      launchedRegistrationEntry(
        desired,
        override.document.environmentKey,
        settings.platform,
      ),
    )
  )
    return ok(
      `Gemini mcpServers.${PRODUCT_IDENTITY.mcpServerKey} in ${override.path} overrides the user registration. Review that settings file before rerunning setup; REA does not modify system or workspace settings.`,
    );
  return ok(undefined);
};
