import { mastracodeMcpDisabledPolicy } from "./MastraCodeSettings.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import type { ClientRegistrationCommand } from "../domain/clientRegistrationCommand.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { err, ok, type Result } from "../domain/result.js";
import { isEnoentError } from "./ClientConfigPath.js";
import {
  clientServerPath,
  clientServerForEdit,
  legacyClientServer,
  shadowedClientServers,
  effectiveClientServer,
  parseClientConfiguration,
  serializeClientConfiguration,
  withClientServers,
  type ClientConfigurationDocument,
  type ClientConfigurationEditFailure,
  type ClientConfigurationParseFailure,
} from "./ClientConfigurationDocument.js";
import { clientConfigurationValuesEqual } from "./ClientConfigurationValues.js";
import {
  throwCleanupFailure,
  admitClientConfigurationCandidate,
  clientConfigurationForWrite,
  mergeClientConfigurationDocuments,
  mergeMimoCodeNativeEntryLayers,
  mimoCodeEarlierUserOverrideEntry,
  mimoCodeNormalizedEntryDocument,
  mimoCodeNativeRegistration,
  mimoCodePostProjectWriteBlocker,
  readApplicableMimoCodeClaudeImport,
  readMimoCodeProjectRegistration,
  readShadowedMimoCodeHomeClaudeImport,
  readClientConfigurationFiles,
  readEffectiveClientRegistrationConfiguration,
  withoutMimoCodeProjectOverrides,
  type ClientConfigurationFileError,
  type ProjectConfigurationReadOptions,
  inlineCaution,
} from "./ClientConfigurationFiles.js";
import {
  clientRegistrationOwnership,
  replaceClientRegistrationLauncher,
} from "./ClientRegistration.js";
import { readClientPolicyBlock } from "./GeminiClientSettings.js";
import { readOpenCodePolicyBlock } from "./OpenCodePolicy.js";
import { admitClientStdioConnection } from "./ClientRegistrationConnection.js";
import type { McpRegistrationClient } from "./McpRegistrationCatalog.js";
import { readRegularFileTextSnapshot } from "../process/RegularFileRead.js";
import { mimoCodeImportScopeConflict } from "./MimoCodeClaudeImport.js";
import { isRecord } from "../kernel/isRecord.js";

const registrationLocation = (client: McpRegistrationClient) => ({
  ...client.setupClient,
  ...client,
  name: client.setupClient?.name ?? client.id,
});

const configurationLayerFailure = (
  error: ClientConfigurationFileError,
): Result<never, ConfigurationError> => {
  throwCleanupFailure(error);
  return err(new ConfigurationError(error.detail));
};

const verifyOpenCodeRegistrationPolicy = async (
  setupClient: McpRegistrationClient["setupClient"],
  platform: NodeJS.Platform,
): Promise<Result<void, ConfigurationError>> => {
  if (setupClient?.name !== "opencode") return ok(undefined);
  const policy = await readOpenCodePolicyBlock(
    setupClient,
    platform,
    undefined,
  );
  if (!policy.ok) return configurationLayerFailure(policy.error);
  return policy.value === undefined
    ? ok(undefined)
    : err(new ConfigurationError(policy.value));
};

const registrationDocumentFailure = (
  client: McpRegistrationClient,
  error:
    | ClientConfigurationParseFailure
    | Exclude<
        ClientConfigurationEditFailure,
        { readonly kind: "shadowed_member" }
      >,
): Result<never, ConfigurationError> =>
  error.kind === "document"
    ? err(error.cause)
    : err(
        new ConfigurationError(
          `Could not register MCP settings at ${client.configPath}: ${error.kind === "serialize" ? errorMessage(error.cause) : error.detail}`,
          {
            cause: error.cause,
            diagnostics: {
              settings_path: client.configPath,
              configured: false,
            },
          },
        ),
      );

const mixedCopilotBlocker = (
  parsed: ClientConfigurationDocument,
  client: McpRegistrationClient,
  original: string,
  legacy: ReturnType<typeof legacyClientServer>,
): ConfigurationError | undefined => {
  const name = PRODUCT_IDENTITY.mcpServerKey;
  if (
    parsed.dialect !== "copilot_cli_project" ||
    !Object.hasOwn(parsed.document, name)
  )
    return undefined;
  const mixedBare =
    parsed.serversPath.length === 0 &&
    (effectiveClientServer(parsed, name) === undefined ||
      Object.keys(parsed.document).some(
        (key) => !Object.hasOwn(parsed.servers, key),
      ));
  if (!mixedBare && legacy === undefined) return undefined;
  const duplicates = shadowedClientServers(original, parsed, name);
  const entries = [
    parsed.document[name],
    ...duplicates.servers,
    ...duplicates.legacyServers,
  ];
  if (legacy !== undefined && Object.hasOwn(parsed.servers, name))
    entries.push(parsed.servers[name]);
  const copilot = {
    name: "copilot_cli",
    format: "copilot_cli",
    registrationProfile: client.registrationProfile,
    configPath: client.configPath,
  } as const;
  if (
    entries.every(
      (entry) => clientRegistrationOwnership(entry, copilot) === "owned",
    )
  )
    return undefined;
  return new ConfigurationError(
    `Could not verify REA ownership of every "${name}" entry in ${client.configPath}. Review the project entries and keep one registration before running mcp add again. No settings were written.`,
  );
};

export const prepareRegistration = async (
  path: string,
  client: McpRegistrationClient,
  launcher: ClientRegistrationCommand,
  platform: NodeJS.Platform,
  launcherEnvironment: Readonly<NodeJS.ProcessEnv> = process.env,
  plannedLauncherReplacementPath?: string,
) => {
  if (client.id === "mastracode") {
    const disabled = mastracodeMcpDisabledPolicy(launcherEnvironment);
    if (disabled !== undefined)
      return err(
        new ConfigurationError(`${disabled} No settings were written.`),
      );
  }
  const snapshot = await readRegularFileTextSnapshot(path, {
    symlinks: "reject",
  }).catch((cause: unknown) => {
    if (isEnoentError(cause)) return undefined;
    throw cause;
  });
  const original = snapshot?.text;
  const empty = serializeClientConfiguration({}, client.format);
  if (!empty.ok)
    return err(
      new ConfigurationError(
        "An empty client configuration could not be serialized.",
      ),
    );
  const target = parseClientConfiguration(
    original ?? empty.value,
    client.format,
  );
  if (!target.ok) return registrationDocumentFailure(client, target.error);
  const location = registrationLocation(client);
  const read = await readClientConfigurationFiles(
    location,
    undefined,
    platform,
    {
      targetDocument: target.value,
    },
  );
  if (!read.ok) return configurationLayerFailure(read.error);
  const layers = read.value;
  if (client.id === "mimo-code" && client.setupClient !== undefined) {
    const setupClient = client.setupClient;
    const projectBlocker = await mimoCodePostProjectWriteBlocker({
      client: setupClient,
      writePath: client.configPath,
      sources: layers,
      projectDirectory:
        client.scope === "project"
          ? (client.projectConfiguration?.directory ?? client.projectRoot)
          : process.cwd(),
      platform,
      owned: (entry) =>
        clientRegistrationOwnership(entry, setupClient) === "owned",
    });
    if (!projectBlocker.ok)
      return configurationLayerFailure(projectBlocker.error);
    if (projectBlocker.value !== undefined)
      return err(
        new ConfigurationError(
          `${projectBlocker.value} No settings were written.`,
        ),
      );
  }
  const mimoNative =
    client.id === "mimo-code" && client.scope !== "project"
      ? mimoCodeNativeRegistration(layers)
      : undefined;
  let mimoImportEntry: Record<string, unknown> | undefined;
  let mimoImportPath: string | undefined;
  let mimoImportHome = false;
  if (
    client.id === "mimo-code" &&
    client.setupClient !== undefined &&
    (mimoNative === undefined
      ? !layers.some(
          (source) =>
            effectiveClientServer(source, PRODUCT_IDENTITY.mcpServerKey) !==
            undefined,
        )
      : !mimoNative.launcher)
  ) {
    const imported = await readApplicableMimoCodeClaudeImport(
      client.setupClient,
      client.scope === "project"
        ? (client.projectConfiguration?.directory ?? client.projectRoot)
        : process.cwd(),
      platform,
      undefined,
      mimoNative?.row ?? false,
    );
    if (!imported.ok) {
      throwCleanupFailure(imported.error);
      return err(
        new ConfigurationError(
          `${imported.error.detail} No settings were written.`,
        ),
      );
    }
    if (imported.value !== undefined) {
      if (
        clientRegistrationOwnership(
          imported.value.entry,
          client.setupClient,
        ) !== "owned"
      )
        return err(
          new ConfigurationError(
            `MiMo Code imports the "${PRODUCT_IDENTITY.mcpServerKey}" registration from Claude Code settings in ${imported.value.path}, and that registration is not REA-owned, so registration did not shadow it with a native entry. Rename or remove that registration in ${imported.value.path}, then rerun. No settings were written.`,
          ),
        );
      mimoImportEntry = imported.value.entry;
      mimoImportPath = imported.value.path;
      mimoImportHome = (client.setupClient.claudeImportPaths ?? []).includes(
        imported.value.path,
      );
    }
    if (client.scope !== "project" && mimoNative?.row !== true) {
      const home = await readShadowedMimoCodeHomeClaudeImport(
        client.setupClient,
        imported.value,
      );
      if (!home.ok) {
        throwCleanupFailure(home.error);
        return err(
          new ConfigurationError(
            `${home.error.detail} No settings were written.`,
          ),
        );
      }
      if (
        home.value !== undefined &&
        clientRegistrationOwnership(home.value.entry, client.setupClient) !==
          "owned"
      )
        return err(
          new ConfigurationError(
            `MiMo Code imports the "${PRODUCT_IDENTITY.mcpServerKey}" registration from Claude Code settings in ${home.value.path}, and that registration is not REA-owned, so registration did not shadow it with a native entry. Rename or remove that registration in ${home.value.path}, then rerun. No settings were written.`,
          ),
        );
      if (
        home.value !== undefined &&
        mimoImportEntry !== undefined &&
        mimoCodeImportScopeConflict(
          home.value.entry,
          mimoImportEntry,
          {},
          platform,
        )
      )
        return err(
          new ConfigurationError(
            `MiMo Code imports the "${PRODUCT_IDENTITY.mcpServerKey}" registration from Claude Code settings in ${home.value.path} and in ${mimoImportPath}, with different environment, timeout, or activation settings for each scope. One global native registration cannot preserve both, so registration did not shadow either import. Align the settings in those files, or remove one registration, then rerun. No settings were written.`,
          ),
        );
    }
  }
  const writeDocument = clientConfigurationForWrite(target.value, layers);
  if (!writeDocument.ok) return writeDocument;
  const parsed = writeDocument.value;
  const name = PRODUCT_IDENTITY.mcpServerKey;
  const previous = legacyClientServer(parsed, name);
  const blocker = mixedCopilotBlocker(parsed, client, original ?? "", previous);
  if (blocker !== undefined) return err(blocker);
  const targetIndex = layers.findLastIndex(
    ({ sourcePath }) => sourcePath === client.configPath,
  );
  const mimoPostProject =
    client.id === "mimo-code" &&
    client.scope !== "project" &&
    client.setupClient !== undefined &&
    (client.setupClient.openCodeUserOverridePaths ?? []).includes(
      client.configPath,
    );
  let mimoProjectEntry: unknown;
  if (mimoPostProject && client.setupClient !== undefined) {
    const project = await readMimoCodeProjectRegistration(
      client.setupClient,
      process.cwd(),
      platform,
    );
    if (!project.ok) return configurationLayerFailure(project.error);
    mimoProjectEntry = project.value?.entry;
  }
  const lower = layers.slice(0, targetIndex);
  const mimoOverrides = new Set(
    client.setupClient?.openCodeUserOverridePaths ?? [],
  );
  const mimoImportDocument =
    mimoImportEntry === undefined
      ? []
      : [mimoCodeNormalizedEntryDocument(mimoImportEntry)];
  const inherited = mergeClientConfigurationDocuments(
    client.id === "mimo-code" && client.scope !== "project"
      ? [
          ...(mimoImportHome ? mimoImportDocument : []),
          ...lower.filter(
            ({ sourcePath }) =>
              sourcePath === undefined || !mimoOverrides.has(sourcePath),
          ),
          ...(mimoImportHome ? [] : mimoImportDocument),
          ...(mimoProjectEntry === undefined
            ? []
            : [mimoCodeNormalizedEntryDocument(mimoProjectEntry)]),
          ...lower.filter(
            ({ sourcePath }) =>
              sourcePath !== undefined && mimoOverrides.has(sourcePath),
          ),
        ]
      : lower,
    platform,
  );
  const replaced = replaceClientRegistrationLauncher(
    { dialect: parsed.dialect, profile: client.registrationProfile },
    [launcher.command, ...launcher.args],
    parsed.dialect === "copilot_cli_project" &&
      !Object.hasOwn(parsed.servers, name)
      ? previous?.value
      : clientServerForEdit(parsed, name),
    (inherited === undefined
      ? undefined
      : effectiveClientServer(inherited, PRODUCT_IDENTITY.mcpServerKey)) ??
      mimoImportEntry,
  );
  if (!replaced.ok) return replaced;
  const importAboveTarget =
    mimoImportEntry !== undefined &&
    !mimoImportHome &&
    !(client.setupClient?.openCodeUserOverridePaths ?? []).includes(
      client.configPath,
    );
  const desiredEntry =
    mimoImportEntry === undefined
      ? replaced.value
      : importAboveTarget
        ? mergeMimoCodeNativeEntryLayers(
            replaced.value,
            Object.fromEntries(
              Object.entries(mimoImportEntry).filter(([key]) =>
                ["environment", "timeout", "enabled"].includes(key),
              ),
            ),
            platform,
          )
        : mergeMimoCodeNativeEntryLayers(
            mimoImportEntry,
            replaced.value,
            platform,
          );
  const earlierOverride =
    mimoImportEntry === undefined || client.setupClient === undefined
      ? undefined
      : mimoCodeEarlierUserOverrideEntry(
          { ...client.setupClient, configPath: client.configPath },
          layers,
          platform,
        );
  const desiredWithoutEarlier =
    earlierOverride === undefined
      ? desiredEntry
      : withoutMimoCodeProjectOverrides(
          desiredEntry,
          earlierOverride,
          effectiveClientServer(parsed, name),
          platform,
        );
  const desiredValue =
    mimoProjectEntry === undefined
      ? desiredWithoutEarlier
      : withoutMimoCodeProjectOverrides(
          desiredWithoutEarlier,
          mimoProjectEntry,
          effectiveClientServer(parsed, name),
          platform,
        );
  if (client.setupClient !== undefined) {
    const policy = await readClientPolicyBlock(
      client.setupClient,
      parsed,
      desiredValue,
      undefined,
      launcherEnvironment,
      platform,
    );
    if (!policy.ok) return configurationLayerFailure(policy.error);
    if (policy.value !== undefined)
      return err(
        new ConfigurationError(`${policy.value} No settings were written.`),
      );
  }
  const updated = withClientServers(
    parsed,
    {
      ...parsed.servers,
      [PRODUCT_IDENTITY.mcpServerKey]: desiredValue,
    },
    platform,
    PRODUCT_IDENTITY.mcpServerKey,
  );
  const legacy = previous?.path;
  const serialized = serializeClientConfiguration(
    updated,
    client.format,
    original,
    [
      clientServerPath(parsed, PRODUCT_IDENTITY.mcpServerKey),
      ...(legacy === undefined ? [] : [legacy]),
      ...(parsed.dialect === "muse" ? [["schema_version"]] : []),
    ],
    { removeShadowedMembersAt: legacy === undefined ? [] : [legacy] },
  );
  if (!serialized.ok)
    return serialized.error.kind === "shadowed_member"
      ? err(
          new ConfigurationError(
            `Client configuration member is shadowed at ${serialized.error.path.join(".")}.`,
          ),
        )
      : registrationDocumentFailure(client, serialized.error);
  const candidate = parseClientConfiguration(serialized.value, client.format);
  if (!candidate.ok)
    return registrationDocumentFailure(client, candidate.error);
  const effective = admitClientConfigurationCandidate(
    location,
    layers,
    candidate.value,
    platform,
  );
  if (!effective.ok) return configurationLayerFailure(effective.error);
  const admitted = admitEffectiveLauncherOrPlannedReplacement(
    client,
    effective.value,
    launcher,
    layers.map((source) =>
      source.sourcePath === client.configPath
        ? { ...candidate.value, sourcePath: client.configPath }
        : source,
    ),
    plannedLauncherReplacementPath,
  );
  if (!admitted.ok) return admitted;
  const project = await verifyProjectLauncher(
    client,
    launcher,
    platform,
    path,
    {
      candidates: [
        {
          path: client.configPath,
          original: target.value,
          replacement: candidate.value,
        },
      ],
      allowMissing: snapshot === undefined,
    },
  );
  if (!project.ok) return project;
  return ok({
    path,
    client,
    launcher,
    platform,
    snapshot,
    original,
    parsed,
    updated,
    contents: serialized.value,
    plannedLauncherReplacementPath,
  });
};

const plannedLauncherReplacement = (
  client: McpRegistrationClient,
  effective: ClientConfigurationDocument | undefined,
  layers: readonly {
    readonly sourcePath?: string | undefined;
    readonly servers: ClientConfigurationDocument["servers"];
  }[],
  plannedPath: string | undefined,
): boolean => {
  if (
    plannedPath === undefined ||
    plannedPath === client.configPath ||
    client.setupClient === undefined
  )
    return false;
  const commandLayers = layers.filter((source) => {
    const entry = effectiveClientServer(
      source as ClientConfigurationDocument,
      PRODUCT_IDENTITY.mcpServerKey,
    );
    return (
      isRecord(entry) &&
      (Object.hasOwn(entry, "command") || Object.hasOwn(entry, "url"))
    );
  });
  const winning = commandLayers.at(-1);
  if (winning?.sourcePath !== plannedPath) return false;
  const entry = effectiveClientServer(
    winning as ClientConfigurationDocument,
    PRODUCT_IDENTITY.mcpServerKey,
  );
  const effectiveEntry =
    effective === undefined
      ? undefined
      : effectiveClientServer(effective, PRODUCT_IDENTITY.mcpServerKey);
  return (
    isRecord(entry) &&
    isRecord(effectiveEntry) &&
    (entry.type === undefined || entry.type === "local") &&
    (effectiveEntry.type === undefined || effectiveEntry.type === "local") &&
    !Object.hasOwn(entry, "url") &&
    !Object.hasOwn(effectiveEntry, "url") &&
    clientConfigurationValuesEqual(effectiveEntry.command, entry.command) &&
    clientRegistrationOwnership(entry, client.setupClient) === "owned"
  );
};

const admitEffectiveLauncherOrPlannedReplacement = (
  client: McpRegistrationClient,
  effective: ClientConfigurationDocument | undefined,
  launcher: ClientRegistrationCommand,
  layers: readonly {
    readonly sourcePath?: string | undefined;
    readonly servers: ClientConfigurationDocument["servers"];
  }[],
  plannedPath: string | undefined,
): Result<void, ConfigurationError> => {
  const admitted = admitEffectiveLauncher(client, effective, launcher);
  return admitted.ok ||
    plannedLauncherReplacement(client, effective, layers, plannedPath)
    ? ok(undefined)
    : admitted;
};

const admitEffectiveLauncher = (
  client: McpRegistrationClient,
  effective: ClientConfigurationDocument | undefined,
  launcher: ClientRegistrationCommand,
  overridePath?: string,
): Result<void, ConfigurationError> => {
  const admitted = admitClientStdioConnection(
    effective === undefined
      ? undefined
      : effectiveClientServer(effective, PRODUCT_IDENTITY.mcpServerKey),
    {
      dialect: effective?.dialect ?? client.format,
      profile: client.registrationProfile,
    },
  );
  if (
    !admitted.ok ||
    admitted.value.command !== launcher.command ||
    !clientConfigurationValuesEqual(admitted.value.args, launcher.args)
  )
    return err(
      new ConfigurationError(
        admitted.ok
          ? `A higher-priority configuration${overridePath === undefined ? "" : ` at ${overridePath}`} overrides the selected stdio launcher. Update that source before registering this command.${inlineCaution(client)}`
          : admitted.error.cause.message,
        {
          ...(admitted.ok ? {} : { cause: admitted.error.cause }),
          diagnostics: {
            settings_path: client.configPath,
            ...(overridePath === undefined
              ? {}
              : { override_path: overridePath }),
            ...(client.inlineConfiguration === undefined
              ? {}
              : { inline_origin: client.inlineConfiguration.origin }),
          },
        },
      ),
    );
  return ok(undefined);
};

const verifyProjectLauncher = async (
  client: McpRegistrationClient,
  launcher: ClientRegistrationCommand,
  platform: NodeJS.Platform,
  transactionPath: string,
  proposed?: Pick<ProjectConfigurationReadOptions, "candidates"> & {
    readonly allowMissing: boolean;
  },
): Promise<Result<void, ConfigurationError>> => {
  if (client.scope !== "project" || client.projectConfiguration === undefined)
    return ok(undefined);
  const project = client.projectConfiguration;
  const policy = await verifyOpenCodeRegistrationPolicy(
    project.userClient,
    platform,
  );
  if (!policy.ok) return policy;
  const effective = await readEffectiveClientRegistrationConfiguration(
    project.userClient,
    undefined,
    platform,
    {
      projectDirectory: project.directory,
      writeTarget: {
        path: client.configPath,
        transactionPath,
        allowMissing: proposed?.allowMissing ?? false,
      },
      ...(proposed?.candidates === undefined
        ? {}
        : { candidates: proposed.candidates }),
    },
  );
  if (!effective.ok) return configurationLayerFailure(effective.error);
  const { document, launcherConfigPath } = effective.value;
  return admitEffectiveLauncher(
    client,
    document,
    launcher,
    launcherConfigPath === client.configPath ? undefined : launcherConfigPath,
  );
};

export type PreparedRegistration = Extract<
  Awaited<ReturnType<typeof prepareRegistration>>,
  { readonly ok: true }
>["value"];

export const verifyEffectiveRegistration = async (
  prepared: PreparedRegistration,
  targetText: string,
): Promise<Result<void, ConfigurationError>> => {
  const { client, launcher, platform } = prepared;
  const policy = await verifyOpenCodeRegistrationPolicy(
    client.setupClient,
    platform,
  );
  if (!policy.ok) return policy;
  const parsed = parseClientConfiguration(targetText, client.format);
  if (!parsed.ok) return registrationDocumentFailure(client, parsed.error);
  const layers = await readClientConfigurationFiles(
    registrationLocation(client),
    undefined,
    platform,
    { targetDocument: parsed.value },
  );
  if (!layers.ok) return configurationLayerFailure(layers.error);
  const admitted = admitEffectiveLauncherOrPlannedReplacement(
    client,
    mergeClientConfigurationDocuments(layers.value, platform),
    launcher,
    layers.value,
    prepared.plannedLauncherReplacementPath,
  );
  return admitted.ok
    ? verifyProjectLauncher(client, launcher, platform, prepared.path)
    : admitted;
};
