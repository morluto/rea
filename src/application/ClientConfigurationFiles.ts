import {
  clientProjectConfigurationPaths,
  isKiroAgentConfigurationPath,
} from "./SupportedClientLocations.js";
import { err, ok, type Result } from "../domain/result.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import { readRegularFileText } from "../process/RegularFileRead.js";
import {
  MUSE_SETTINGS_SCHEMA_VERSION,
  clientServerRowsReplace,
  effectiveClientServer,
  parseClientConfiguration,
  type ClientConfigurationDocument,
  type ClientConfigurationFormat,
  type ClientInlineConfiguration,
  type ClientRegistrationDialect,
} from "./ClientConfigurationDocument.js";
import { clientConfigurationValuesEqual } from "./ClientConfigurationValues.js";
import type { SetupClient } from "./SupportedClients.js";
import {
  ClientRegistrationEnvironmentShapeError,
  clientRegistrationEnvironment,
} from "./ClientRegistrationEnvironment.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import {
  environmentKey,
  mergeEnvironmentOverrides,
} from "../process/snapshotEnvironment.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { isRecord } from "../kernel/isRecord.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { lstat, realpath, stat } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { isQualifiedCallerPath } from "../filesystem/callerPath.js";
import { canonicalCallerPath } from "../filesystem/canonicalCallerPath.js";
import { isMissingPathError } from "../filesystem/isMissingPathError.js";
import { isEnoentError } from "./ClientConfigPath.js";
import { gitWorktreeRootOrCwd } from "./McpRegistrationGit.js";
import { mergeRegistrationEnvironment } from "./UserConfigurationLocation.js";
import {
  mimoCodeClaudeImportDocument,
  mimoCodeClaudeImportPaths,
  readMimoCodeClaudeImport,
  type MimoCodeClaudeImport,
} from "./MimoCodeClaudeImport.js";

export type ClientRegistrationScope = "user" | "project";

export type ClientConfigurationSource = ClientConfigurationDocument &
  (
    | {
        readonly sourcePath: string;
        readonly inlineOrigin?: undefined;
        readonly scope?: ClientRegistrationScope;
      }
    | {
        readonly sourcePath?: undefined;
        readonly inlineOrigin: ClientInlineConfiguration["origin"];
        readonly scope?: undefined;
        readonly caution?: string;
      }
  );

type ProjectConfigurationSource = ClientConfigurationSource & {
  readonly sourcePath: string;
  readonly scope: "project";
};

const invalidEnvironment = (
  path: string,
  error: ConfigurationError,
  overrides: Readonly<Record<string, string>> | undefined,
  platform: NodeJS.Platform,
): ClientConfigurationFileError => {
  const constraints = error.settings
    .map(({ setting, constraint }) => `${setting}: ${constraint}`)
    .join("; ");
  const overrideNames = new Set(
    Object.keys(overrides ?? {}).map((name) =>
      platform === "win32" ? name.toUpperCase() : name,
    ),
  );
  const overrideSettings = error.settings
    .map(({ setting }) => setting)
    .filter((setting) =>
      overrideNames.has(platform === "win32" ? setting.toUpperCase() : setting),
    );
  const location =
    overrideSettings.length > 0
      ? `The proposed registration environment includes launch overrides (${overrideSettings.join(", ")}) that do not satisfy the effective REA configuration constraints`
      : overrideNames.size > 0
        ? `The effective REA server environment for ${path} is invalid; check the client configuration and proposed launch overrides`
        : `Configuration ${path} has an invalid REA server environment`;
  return {
    kind: "malformed",
    path,
    detail: `${location}: ${constraints}${constraints.endsWith(".") ? "" : "."} ${overrideNames.size === 0 ? "Repair it" : "Check the launch environment and any existing registration settings"} before retrying.`,
  };
};

export interface ClientConfigurationFileError {
  readonly kind:
    | "unreadable"
    | "malformed"
    | "unresolved"
    | "unknown_project_root";
  readonly path: string;
  readonly detail: string;
  readonly cleanupFailure?: RegularFileCleanupFailure;
  readonly scope?: ClientRegistrationScope;
}

export const throwCleanupFailure = (
  error: ClientConfigurationFileError,
  resources?: ArtifactResourceScope,
): void => {
  if (resources === undefined && error.cleanupFailure !== undefined)
    throw error.cleanupFailure;
};

type ClientConfigurationLocation = Pick<
  SetupClient,
  | "name"
  | "registrationProfile"
  | "configPath"
  | "configPaths"
  | "configPathError"
  | "readOnlyLowerLayers"
  | "inlineConfiguration"
  | "readUpperLayers"
> & { readonly format?: ClientConfigurationFormat };

interface ClientConfigurationReadOptions {
  readonly writeOverrides?: Readonly<Record<string, string>>;
  /** The writer's verified snapshot of the selected path, which must not be reopened here. */
  readonly targetDocument?: ClientConfigurationDocument;
}

const configurationEnvironmentFailure = (
  client: ClientConfigurationLocation,
  platform: NodeJS.Platform,
  {
    path,
    document,
    validation,
    overrides,
  }: {
    readonly path: string;
    readonly document: ClientConfigurationDocument | undefined;
    readonly validation: "fragment" | "effective";
    readonly overrides?: Readonly<Record<string, string>> | undefined;
  },
): ClientConfigurationFileError | undefined => {
  const environment = clientRegistrationEnvironment(
    document,
    client,
    platform,
    overrides,
    validation,
  );
  return environment.ok
    ? undefined
    : invalidEnvironment(path, environment.error, overrides, platform);
};

export const readConfigurationText = async (
  path: string,
  resources?: ArtifactResourceScope,
): Promise<Result<string | undefined, ClientConfigurationFileError>> => {
  try {
    return ok(
      await readRegularFileText(
        path,
        resources === undefined ? {} : { resources },
      ),
    );
  } catch (cause: unknown) {
    if (isEnoentError(cause)) return ok(undefined);
    return err({
      kind: "unreadable",
      path,
      detail: `Configuration ${path} could not be read: ${errorMessage(cause)}`,
      ...(cause instanceof RegularFileCleanupFailure
        ? { cleanupFailure: cause }
        : {}),
    });
  }
};

export const readConfigurationFile = async (
  path: string,
  format: ClientConfigurationFormat | undefined,
  resources?: ArtifactResourceScope,
): Promise<
  Result<ClientConfigurationDocument | undefined, ClientConfigurationFileError>
> => {
  const source = await readConfigurationText(path, resources);
  if (!source.ok) return source;
  const content = source.value;
  if (content === undefined) return ok(undefined);
  const parsed = parseClientConfiguration(content, format);
  return parsed.ok
    ? parsed
    : err({
        kind: "malformed",
        path,
        detail: `Configuration ${path} is malformed: ${parsed.error.detail}`,
      });
};

export const readClientConfigurationFiles = async (
  client: ClientConfigurationLocation,
  resources: ArtifactResourceScope | undefined,
  platform: NodeJS.Platform,
  { writeOverrides, targetDocument }: ClientConfigurationReadOptions = {},
): Promise<
  Result<readonly ClientConfigurationSource[], ClientConfigurationFileError>
> => {
  const validateFragment = (
    path: string,
    document: ClientConfigurationDocument,
  ) =>
    configurationEnvironmentFailure(client, platform, {
      path,
      document,
      validation: "fragment",
      overrides: path === client.configPath ? writeOverrides : undefined,
    });
  const deferFragmentValidation =
    client.format === "opencode" ||
    client.format === "mimo_code" ||
    client.name === "kiro";
  const documents = await readUserConfigurationSources(
    client,
    resources,
    targetDocument,
    deferFragmentValidation
      ? undefined
      : (path, document) =>
          path === client.configPath || client.readOnlyLowerLayers !== true
            ? validateFragment(path, document)
            : undefined,
  );
  if (!documents.ok) return documents;
  const effective = mergeClientConfigurationDocuments(
    documents.value,
    platform,
    client.name === "kiro",
  );
  const upperAmbiguity = ambiguousOpenCodeUpperRow(effective, documents.value);
  if (upperAmbiguity !== undefined) return err(upperAmbiguity);
  if (deferFragmentValidation) {
    const replacesRows =
      client.name === "kiro" || clientServerRowsReplace(effective?.dialect);
    const writing =
      targetDocument !== undefined || writeOverrides !== undefined;
    for (const source of documents.value) {
      const path = source.sourcePath;
      if (
        path === undefined ||
        client.format === "mimo_code" ||
        (replacesRows && !(writing && path === client.configPath))
      )
        continue;
      const failure = validateFragment(path, source);
      if (failure !== undefined) return err(failure);
    }
  }
  if (client.format === "mimo_code") return documents;
  const failure = configurationEnvironmentFailure(client, platform, {
    path: client.configPath,
    document: effective,
    validation: "effective",
    overrides: writeOverrides,
  });
  return failure === undefined ? documents : err(failure);
};

export const inlineSources = ({
  inlineConfiguration,
}: Pick<SetupClient, "inlineConfiguration">): readonly Extract<
  ClientConfigurationSource,
  { readonly inlineOrigin: string }
>[] =>
  inlineConfiguration?.documents.map((document) => ({
    ...document,
    inlineOrigin: inlineConfiguration.origin,
    ...(inlineConfiguration.caution === undefined
      ? {}
      : { caution: inlineConfiguration.caution }),
  })) ?? [];

export const inlineCaution = ({
  inlineConfiguration,
}: Pick<SetupClient, "inlineConfiguration">): string =>
  inlineConfiguration?.caution === undefined
    ? ""
    : ` ${inlineConfiguration.caution}`;

export const reachedReadOnlyFile = async (
  paths: readonly string[],
  readOnlyFiles: readonly string[],
  platform: NodeJS.Platform,
): Promise<
  { readonly path: string; readonly readOnlyFile: string } | undefined
> => {
  const destination = (path: string) =>
    canonicalCallerPath(path).catch(() => path);
  const identity = (path: string) =>
    stat(path, { bigint: true }).catch(() => undefined);
  const protectedFiles = await Promise.all(
    readOnlyFiles.map(async (path) => ({
      path,
      destination: await destination(path),
      identity: await identity(path),
    })),
  );
  for (const path of paths) {
    const canonical = await destination(path);
    const stat = await identity(path);
    const matched = protectedFiles.find(
      (file) =>
        filesystemPathKey(file.destination, platform) ===
          filesystemPathKey(canonical, platform) ||
        (stat !== undefined &&
          stat.ino !== 0n &&
          file.identity?.ino === stat.ino &&
          file.identity.dev === stat.dev),
    );
    if (matched !== undefined) return { path, readOnlyFile: matched.path };
  }
  return undefined;
};

export const reachedReadOnlyFileDetail = ({
  path,
  readOnlyFile,
}: {
  readonly path: string;
  readonly readOnlyFile: string;
}): string =>
  `${path} reaches the system configuration file ${readOnlyFile}, which REA does not edit. Select a file that does not reach it.`;

export const currentUpperLayers = async <
  Client extends Pick<
    SetupClient,
    "configPath" | "inlineConfiguration" | "readUpperLayers"
  >,
>(
  client: Client,
  resources?: ArtifactResourceScope,
): Promise<Result<Client, ClientConfigurationFileError>> => {
  if (client.readUpperLayers === undefined) return ok(client);
  const read = await client.readUpperLayers(resources);
  if (!read.ok)
    return err({
      kind: "unreadable",
      path: read.error.path,
      detail: read.error.message,
    });
  const { inlineConfiguration: _selected, ...rest } = client;
  return ok({
    ...(rest as Client),
    ...(read.value === undefined ? {} : { inlineConfiguration: read.value }),
  });
};

const readUserConfigurationSources = async (
  client: ClientConfigurationLocation,
  resources: ArtifactResourceScope | undefined,
  targetDocument?: ClientConfigurationDocument,
  validate?: (
    path: string,
    document: ClientConfigurationDocument,
  ) => ClientConfigurationFileError | undefined,
): Promise<
  Result<readonly ClientConfigurationSource[], ClientConfigurationFileError>
> => {
  if (client.configPathError !== undefined)
    return err({
      kind: "unreadable",
      path: client.configPath,
      detail: client.configPathError,
    });
  const paths = client.configPaths ?? [client.configPath];
  if (targetDocument !== undefined && !paths.includes(client.configPath))
    return err({
      kind: "unreadable",
      path: client.configPath,
      detail:
        "The selected configuration is missing from the native load order.",
    });
  const documents: ClientConfigurationSource[] = [];
  for (const path of paths) {
    const document =
      path === client.configPath && targetDocument !== undefined
        ? ok(targetDocument)
        : await readConfigurationFile(path, client.format, resources);
    if (!document.ok) return document;
    if (document.value === undefined) continue;
    const failure = validate?.(path, document.value);
    if (failure !== undefined) return err(failure);
    documents.push({ ...document.value, sourcePath: path });
  }
  const upper = await currentUpperLayers(client, resources);
  if (!upper.ok) return upper;
  documents.push(...inlineSources(upper.value));
  return ok(documents);
};

export const admitClientConfigurationCandidate = (
  client: ClientConfigurationLocation,
  sources: readonly ClientConfigurationSource[],
  candidate: ClientConfigurationDocument,
  platform: NodeJS.Platform,
): Result<
  ClientConfigurationDocument | undefined,
  ClientConfigurationFileError
> => {
  const path = client.configPath;
  const fragment = configurationEnvironmentFailure(client, platform, {
    path,
    document: candidate,
    validation: "fragment",
  });
  if (fragment !== undefined) return err(fragment);
  const effective = mergeClientConfigurationDocuments(
    sources.map((source) => (source.sourcePath === path ? candidate : source)),
    platform,
  );
  const failure = configurationEnvironmentFailure(client, platform, {
    path,
    document: effective,
    validation: "effective",
  });
  return failure === undefined ? ok(effective) : err(failure);
};

const mergeConfigurationValue = (previous: unknown, next: unknown): unknown => {
  if (!isRecord(previous) || !isRecord(next)) return next;
  return Object.fromEntries(
    [...new Set([...Object.keys(previous), ...Object.keys(next)])].map(
      (key) => [
        key,
        Object.hasOwn(next, key)
          ? mergeConfigurationValue(previous[key], next[key])
          : previous[key],
      ],
    ),
  );
};

export const clientWriteDialect = (
  dialect: ClientRegistrationDialect,
  sources: readonly ClientConfigurationDocument[],
): ClientRegistrationDialect =>
  dialect === "opencode" &&
  sources.some(({ dialect }) => dialect === "opencode_v2")
    ? "opencode_v2"
    : dialect;

export const clientConfigurationForWrite = (
  parsed: ClientConfigurationDocument,
  sources: readonly ClientConfigurationDocument[],
): Result<ClientConfigurationDocument, ConfigurationError> => {
  if (
    parsed.dialect === "muse" &&
    !Object.hasOwn(parsed.document, "schema_version")
  )
    return ok({
      ...parsed,
      requiresRewrite: true,
      document: {
        ...parsed.document,
        schema_version: MUSE_SETTINGS_SCHEMA_VERSION,
      },
    });
  if (
    parsed.dialect !== "opencode" ||
    clientWriteDialect(parsed.dialect, sources) !== "opencode_v2"
  )
    return ok(parsed);
  if (Object.hasOwn(parsed.servers, "servers"))
    return err(
      new ConfigurationError(
        "A legacy OpenCode server named servers conflicts with the effective native server table. Repair this ambiguity before rerunning setup.",
      ),
    );
  return ok({
    ...parsed,
    dialect: "opencode_v2",
    serversPath: ["mcp", "servers"],
    servers: {},
    legacyServers: parsed.servers,
    legacyServersKey: "mcp",
  });
};

export const effectiveClientConfiguration = (
  sources: readonly ClientConfigurationSource[],
  target:
    | {
        readonly client: Pick<SetupClient, "configPath" | "configPaths">;
        readonly document: ClientConfigurationDocument | undefined;
      }
    | undefined,
  platform: NodeJS.Platform,
): ClientConfigurationDocument | undefined => {
  const documents =
    target === undefined
      ? sources
      : [
          ...(target.client.configPaths ?? [target.client.configPath]).flatMap(
            (path) => {
              const document =
                path === target.client.configPath
                  ? target.document
                  : sources.find(({ sourcePath }) => sourcePath === path);
              return document === undefined ? [] : [document];
            },
          ),
          ...sources.filter(({ inlineOrigin }) => inlineOrigin !== undefined),
        ];
  return mergeClientConfigurationDocuments(documents, platform);
};

export const inlineRegistrationOrigins = (
  client: Pick<SetupClient, "inlineConfiguration">,
): readonly ClientInlineConfiguration["origin"][] => {
  const inline = client.inlineConfiguration;
  const name = PRODUCT_IDENTITY.mcpServerKey;
  return inline !== undefined &&
    inline.documents.some(
      ({ servers, legacyServers }) =>
        Object.hasOwn(servers, name) || Object.hasOwn(legacyServers, name),
    )
    ? [inline.origin]
    : [];
};

const upperLayerCaution = (sources: readonly ClientConfigurationSource[]) => {
  const caution = sources.find(
    ({ inlineOrigin }) => inlineOrigin !== undefined,
  );
  return caution?.inlineOrigin !== undefined && caution.caution !== undefined
    ? { upperLayerCaution: caution.caution }
    : {};
};
const readOnlySourcePath = (
  source: ClientConfigurationSource | undefined,
): string | undefined =>
  source !== undefined &&
  "readOnlyPath" in source &&
  typeof source.readOnlyPath === "string"
    ? source.readOnlyPath
    : undefined;

const overridingFileFact = (
  active: readonly ServerDeclaration[],
): Pick<
  EffectiveClientRegistrationConfiguration,
  "overridingConfigPath" | "overridingLauncherPath" | "overridingActivationPath"
> => {
  const path = readOnlySourcePath(active.at(-1)?.source);
  if (path === undefined) return {};
  const launcher = readOnlySourcePath(
    active.findLast(declaresLauncher)?.source,
  );
  const activation = readOnlySourcePath(
    active.findLast(declaresActivation)?.source,
  );
  return {
    overridingConfigPath: path,
    ...(launcher === undefined ? {} : { overridingLauncherPath: launcher }),
    ...(activation === undefined
      ? {}
      : { overridingActivationPath: activation }),
  };
};

const ambiguousOpenCodeUpperRow = (
  document: ClientConfigurationDocument | undefined,
  sources: readonly ClientConfigurationSource[],
): ClientConfigurationFileError | undefined => {
  if (document?.dialect !== "opencode") return undefined;
  const selected = serverDeclarations(sources).at(-1);
  const path = readOnlySourcePath(selected?.source);
  if (
    selected === undefined ||
    path === undefined ||
    !declaresLauncher(selected)
  )
    return undefined;
  const merged = effectiveClientServer(document, PRODUCT_IDENTITY.mcpServerKey);
  if (clientConfigurationValuesEqual(merged, selected.entry)) return undefined;
  return {
    kind: "unresolved",
    path,
    detail: `OpenCode V1 and V2 select different MCP settings from these legacy rows. Confirm the running OpenCode version and use its native server layout before changing the REA registration. The highest row is in ${path}.`,
  };
};

const declaresActivation = ({ entry }: ServerDeclaration): boolean =>
  isRecord(entry) &&
  ["disabled", "enabled", "enable"].some((key) => Object.hasOwn(entry, key));

export const inlineRegistrationOverride = (
  client: Pick<SetupClient, "configPath" | "configPaths">,
  sources: readonly ClientConfigurationSource[],
  desired: unknown,
  platform: NodeJS.Platform,
  target?: ClientConfigurationDocument,
): ClientInlineConfiguration["origin"] | undefined => {
  const name = PRODUCT_IDENTITY.mcpServerKey;
  const inline = sources.filter(
    ({ inlineOrigin }) => inlineOrigin !== undefined,
  );
  const declaring = inline.findLast(
    (layer) =>
      Object.hasOwn(layer.servers, name) ||
      Object.hasOwn(layer.legacyServers, name),
  );
  if (declaring?.inlineOrigin === undefined) return undefined;
  const files = sources.filter(({ sourcePath }) => sourcePath !== undefined);
  const written = effectiveClientConfiguration(
    files,
    {
      client,
      document: {
        ...(target ?? declaring),
        servers: { [name]: desired },
        legacyServers: {},
      },
    },
    platform,
  );
  const effective = mergeClientConfigurationDocuments(
    [...(written === undefined ? [] : [written]), ...inline],
    platform,
  );
  const launched = (document: ClientConfigurationDocument | undefined) =>
    document === undefined
      ? undefined
      : launchedRegistrationEntry(
          effectiveClientServer(document, name),
          document.environmentKey,
          platform,
        );
  return clientConfigurationValuesEqual(launched(written), launched(effective))
    ? undefined
    : declaring.inlineOrigin;
};

export const inlineRegistrationEnvironment = (
  sources: readonly ClientConfigurationSource[],
  platform: NodeJS.Platform,
): Readonly<Record<string, string>> => {
  const upper = sources.filter(
    ({ inlineOrigin }) => inlineOrigin !== undefined,
  );
  const document = mergeClientConfigurationDocuments(upper, platform);
  if (document === undefined) return {};
  const entry = effectiveClientServer(document, PRODUCT_IDENTITY.mcpServerKey);
  const environment = isRecord(entry)
    ? entry[document.environmentKey]
    : undefined;
  return isRecord(environment)
    ? Object.fromEntries(
        Object.entries(environment).filter(
          (setting): setting is [string, string] =>
            typeof setting[1] === "string",
        ),
      )
    : {};
};

export const launchedRegistrationEntry = (
  entry: unknown,
  environmentKey: string,
  platform: NodeJS.Platform,
): unknown => {
  if (platform !== "win32" || !isRecord(entry)) return entry;
  const environment = entry[environmentKey];
  if (!isRecord(environment)) return entry;
  return {
    ...entry,
    [environmentKey]: Object.fromEntries(
      Object.entries(mergeEnvironmentOverrides({}, environment, platform)).map(
        ([key, value]) => [key.toUpperCase(), value],
      ),
    ),
  };
};

const mimoCodeNativeServers = (
  servers: Record<string, unknown>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(servers).map(([name, value]) => {
      if (!isRecord(value) || value.disabled === undefined)
        return [name, value];
      const { disabled, ...row } = value;
      return [
        name,
        {
          ...row,
          enabled: typeof disabled === "boolean" ? !disabled : disabled,
        },
      ];
    }),
  );

const effectiveServerEntries = (source: ClientConfigurationDocument) =>
  [
    ...new Set([
      ...Object.keys(source.legacyServers),
      ...Object.keys(source.servers),
    ]),
  ].flatMap((name) => {
    const entry = effectiveClientServer(source, name);
    return entry === undefined && source.dialect === "copilot_cli_project"
      ? []
      : [[name, entry] as const];
  });

export const mergeClientConfigurationDocuments = (
  documents: readonly ClientConfigurationDocument[],
  platform: NodeJS.Platform,
  replaceRows = false,
): ClientConfigurationDocument | undefined => {
  const last = documents.at(-1);
  if (last === undefined) return undefined;
  if (documents.length === 1) return last;
  const dialect = clientWriteDialect(last.dialect, documents);
  if (replaceRows || clientServerRowsReplace(dialect))
    return replacedServerConfiguration(documents);
  const servers: Record<string, unknown> = Object.create(null);
  for (const document of documents) {
    for (const [name, next] of effectiveServerEntries(document)) {
      const previous = servers[name];
      const goose = document.dialect === "goose";
      const merged = goose
        ? isRecord(previous) && isRecord(next)
          ? { ...previous, ...next }
          : next
        : mergeConfigurationValue(previous, next);
      const key = document.environmentKey;
      if (
        !goose &&
        name === PRODUCT_IDENTITY.mcpServerKey &&
        isRecord(merged) &&
        isRecord(merged[key])
      ) {
        const before =
          isRecord(previous) && isRecord(previous[key]) ? previous[key] : {};
        const after = isRecord(next) && isRecord(next[key]) ? next[key] : {};
        servers[name] = {
          ...merged,
          [key]: mergeEnvironmentOverrides(before, after, platform),
        };
      } else servers[name] = merged;
    }
  }
  return {
    ...last,
    dialect,
    servers: dialect === "mimo_code" ? mimoCodeNativeServers(servers) : servers,
    legacyServers: {},
  };
};

export interface EffectiveClientRegistrationConfiguration {
  readonly document: ClientConfigurationDocument | undefined;
  readonly configPath: string;
  readonly scope?: ClientRegistrationScope;
  readonly launcherScope?: ClientRegistrationScope;
  readonly launcherConfigPath?: string;
  readonly activationScope?: ClientRegistrationScope;
  readonly activationConfigPath?: string;
  readonly declarations: readonly ServerDeclaration[];
  readonly projectInspection?: "evaluated" | "untrusted";
  readonly overridingConfigPath?: string;
  readonly overridingLauncherPath?: string;
  readonly overridingActivationPath?: string;
  readonly upperLayerCaution?: string;
  readonly projectSources?: readonly ProjectConfigurationSource[];
  readonly environmentError?: ClientConfigurationFileError;
  readonly projectUserAliases?: readonly {
    readonly path: string;
    readonly source: ClientConfigurationSource;
  }[];
  readonly preservesOriginalRegistration?: true;
  readonly importedRegistration?: true;
}

export const hasProjectRegistrationContribution = ({
  declarations,
}: EffectiveClientRegistrationConfiguration): boolean =>
  declarations.some(({ source }) => source.scope === "project");

export interface ProjectConfigurationReadOptions {
  readonly projectDirectory: string;
  readonly writeTarget?: {
    readonly path: string;
    readonly transactionPath: string;
    readonly allowMissing: boolean;
  };
  readonly mode?: "ownership";
  readonly candidates?: readonly {
    readonly path: string;
    readonly original: ClientConfigurationDocument;
    readonly replacement: ClientConfigurationDocument;
  }[];
}

export const resolveClientProjectConfiguration = async (
  client: Pick<SetupClient, "format">,
  cwd: string | undefined,
  context: Parameters<typeof gitWorktreeRootOrCwd>[0],
): Promise<ProjectConfigurationReadOptions | undefined> => {
  if (cwd === undefined) return undefined;
  const projectDirectory =
    client.format === "mastracode" &&
    isQualifiedCallerPath(cwd, context.platform)
      ? await gitWorktreeRootOrCwd(context, cwd)
      : cwd;
  return { projectDirectory };
};

const supportsProjectConfigurationWalk = (
  client: Pick<SetupClient, "name" | "format">,
): boolean =>
  client.format === "opencode" ||
  client.format === "mimo_code" ||
  client.format === "pi" ||
  client.format === "mastracode" ||
  client.name === "antigravity" ||
  client.format === "amp" ||
  client.name === "devin" ||
  client.name === "copilot_cli" ||
  client.name === "codex" ||
  client.name === "kiro";

export const readEffectiveClientRegistrationConfiguration = async (
  client: SetupClient,
  resources: ArtifactResourceScope | undefined,
  platform: NodeJS.Platform,
  project?: ProjectConfigurationReadOptions,
): Promise<
  Result<EffectiveClientRegistrationConfiguration, ClientConfigurationFileError>
> => {
  if (project === undefined || !supportsProjectConfigurationWalk(client))
    return readEffectiveUserConfiguration(client, resources, platform);
  if (client.configPathError !== undefined)
    return readEffectiveUserConfiguration(client, resources, platform);
  if (!isQualifiedCallerPath(project.projectDirectory, platform))
    return err({
      kind: "unreadable",
      path: project.projectDirectory,
      scope: "project",
      detail:
        "Project configuration inspection requires an absolute directory.",
    });

  const paths = await presentProjectSources(
    client,
    project.projectDirectory,
    platform,
    project.writeTarget,
  );
  if (!paths.ok) return paths;
  const target = project.writeTarget;
  // A project link into a system folder must not become writable.
  if (target !== undefined || project.mode === "ownership") {
    const reached = await reachedReadOnlyFile(
      [
        ...(target === undefined ? [] : [target.path, target.transactionPath]),
        ...paths.value.flatMap(({ path, userPath }) =>
          userPath === undefined ? [path] : [],
        ),
      ],
      client.readOnlyFiles ?? [],
      platform,
    );
    if (reached !== undefined)
      return err({
        kind: "unreadable",
        path: reached.path,
        scope: "project",
        detail: reachedReadOnlyFileDetail(reached),
      });
  }
  if (target !== undefined) {
    const selected = paths.value.find(({ path }) => path === target.path);
    if (selected?.userPath !== undefined)
      return err({
        kind: "unreadable",
        path: target.path,
        scope: "project",
        detail: `Project configuration ${target.path} aliases the user configuration at ${selected.userPath}. Select a project-only file.`,
      });
    if (selected?.aliasesWriteTarget !== true)
      return err({
        kind: "unreadable",
        path: target.path,
        scope: "project",
        detail:
          "The selected file could not be verified in the native project configuration load order.",
      });
  }
  const candidates = new Map<
    string,
    NonNullable<ProjectConfigurationReadOptions["candidates"]>[number]
  >();
  const userOverrides = new Set(client.openCodeUserOverridePaths);
  const layers = paths.value.filter(
    ({ userPath }) =>
      userPath === undefined ||
      client.name === "devin" ||
      client.name === "kiro" ||
      client.format === "mastracode" ||
      userOverrides.has(userPath),
  );
  const userAliasPaths = new Map(
    project.mode === "ownership"
      ? paths.value.flatMap(({ path, userPath }) =>
          userPath === undefined ? [] : [[path, userPath] as const],
        )
      : [],
  );
  const admitted = new Set(
    layers.flatMap(({ path, userPath }) =>
      userPath === undefined ? [path] : [],
    ),
  );
  for (const candidate of project.candidates ?? []) {
    const { path } = candidate;
    if (candidates.has(path))
      return err({
        kind: "unreadable",
        path,
        scope: "project",
        detail: "A proposed project file appears more than once.",
      });
    if (!admitted.has(path))
      return err({
        kind: "unreadable",
        path,
        scope: "project",
        detail:
          "The selected file is missing from the native project configuration load order.",
      });
    candidates.set(path, candidate);
  }
  const publication =
    target === undefined ? undefined : candidates.get(target.path);
  if (publication !== undefined)
    for (const { path, userPath, aliasesWriteTarget } of layers) {
      if (aliasesWriteTarget && userPath === undefined)
        candidates.set(path, publication);
    }
  if (layers.length === 0 && userAliasPaths.size === 0) {
    const pathApi = platform === "win32" ? win32 : posix;
    const user = await readEffectiveUserConfiguration(
      client,
      resources,
      platform,
      client.format === "mimo_code" &&
        (client.claudeImportPaths?.length ?? 0) > 0
        ? pathApi.join(project.projectDirectory, ".claude.json")
        : undefined,
    );
    return user.ok && client.format === "pi" && paths.value.length > 0
      ? ok(projectViewOfUserRegistration(user.value, "evaluated"))
      : user;
  }

  if (client.format === "pi" && layers.length > 0) {
    const trust = await isPiProjectTrusted(
      client.piSettings,
      project.projectDirectory,
      platform,
      resources,
    );
    if (!trust.ok) return err({ ...trust.error, scope: "project" });
    if (!trust.value) {
      const replacementPath = candidates.keys().next().value;
      if (replacementPath !== undefined)
        return err({
          kind: "unreadable",
          path: replacementPath,
          scope: "project",
          detail:
            "Pi does not load MCP configuration from this untrusted project.",
        });
      const user = await readEffectiveUserConfiguration(
        client,
        resources,
        platform,
      );
      return user.ok
        ? ok(projectViewOfUserRegistration(user.value, "untrusted"))
        : user;
    }
  }

  const user = await readUserConfigurationSources(client, resources);
  if (!user.ok) return user;
  const selectedLayers = await codexTrustedProjectLayers(
    client,
    user.value,
    layers,
    platform,
  );
  if (!selectedLayers.ok) return selectedLayers;
  if (client.name === "codex")
    for (const path of candidates.keys())
      if (!selectedLayers.value.some((layer) => layer.path === path)) {
        const directory = codexProjectDirectory(path, platform);
        return err({
          kind: "unreadable",
          path,
          scope: "project",
          detail:
            directory === undefined
              ? `Codex project configuration ${path} is not a .codex/config.toml file.`
              : `Codex has not trusted ${directory}. Set trust_level = "trusted" for that directory in ${client.configPath} before changing its project registration.`,
        });
      }
  const userByPath = new Map(
    user.value.map((source) => [source.sourcePath, source]),
  );
  const userAliases = [...userAliasPaths].flatMap(([path, userPath]) => {
    const source = userByPath.get(userPath);
    return source === undefined ? [] : [{ path, source }];
  });
  const sources = user.value.filter(
    ({ inlineOrigin }) => inlineOrigin === undefined,
  );
  const upper = user.value.filter(
    ({ inlineOrigin }) => inlineOrigin !== undefined,
  );
  const projectSources = new Map<
    string,
    ProjectConfigurationSource | undefined
  >();
  for (const { path, userPath } of selectedLayers.value) {
    if (userPath !== undefined) {
      const source = userByPath.get(userPath);
      if (source?.sourcePath !== undefined)
        sources.push(
          client.name === "devin"
            ? { ...source, sourcePath: path, scope: "project" }
            : source,
        );
      continue;
    }
    let source = projectSources.get(path);
    if (!projectSources.has(path)) {
      const original = candidates.get(path)?.original;
      const configuration =
        original === undefined
          ? await readConfigurationFile(
              path,
              projectDocumentFormat(client),
              resources,
            )
          : ok(original);
      if (!configuration.ok)
        return err({ ...configuration.error, scope: "project" });
      if (configuration.value !== undefined)
        source = {
          ...configuration.value,
          sourcePath: path,
          scope: "project",
        };
    }
    projectSources.delete(path);
    projectSources.set(path, source);
    if (source === undefined) continue;
    sources.push(source);
  }
  sources.push(...upper);

  let importedRegistration = false;
  const nativeDeclarations = serverDeclarations(sources);
  if (
    client.format === "mimo_code" &&
    (client.claudeImportPaths?.length ?? 0) > 0 &&
    !nativeDeclarations.some(declaresLauncher)
  ) {
    const paths = platform === "win32" ? win32 : posix;
    const nativeProject = nativeDeclarations.some(
      ({ source }) => source.scope === "project",
    );
    const nativeUser = nativeDeclarations.some(
      ({ source }) => source.scope !== "project",
    );
    const projectImportPath = paths.join(
      project.projectDirectory,
      ".claude.json",
    );
    const importPaths = [
      ...(nativeUser ? [] : (client.claudeImportPaths ?? [])),
      ...(nativeProject ||
      (client.claudeImportPaths ?? []).includes(projectImportPath)
        ? []
        : [projectImportPath]),
    ];
    const imported =
      importPaths.length === 0
        ? ok(undefined)
        : await readMimoCodeClaudeImport(importPaths, resources);
    if (!imported.ok)
      return err({
        kind: "unreadable",
        scope: (client.claudeImportPaths ?? []).includes(imported.error.path)
          ? "user"
          : "project",
        ...imported.error,
      });
    if (imported.value !== undefined) {
      importedRegistration = true;
      const scope = (client.claudeImportPaths ?? []).includes(
        imported.value.path,
      )
        ? "user"
        : "project";
      const importSource: ClientConfigurationSource = {
        ...mimoCodeClaudeImportDocument(imported.value),
        sourcePath: imported.value.path,
        scope,
      };
      const preProject = user.value.filter(
        ({ inlineOrigin, sourcePath }) =>
          inlineOrigin === undefined &&
          (sourcePath === undefined || !userOverrides.has(sourcePath)),
      );
      const postProject = user.value.filter(
        ({ sourcePath }) =>
          sourcePath !== undefined && userOverrides.has(sourcePath),
      );
      const nativeProjectSources = [...projectSources.values()].filter(
        (source) => source !== undefined,
      );
      sources.splice(
        0,
        sources.length,
        ...(scope === "user" ? [importSource] : []),
        ...preProject,
        ...(scope === "project" ? [importSource] : []),
        ...nativeProjectSources,
        ...postProject,
        ...upper,
      );
    }
  }

  if (client.name === "kiro" && project.mode !== "ownership") {
    const agent = selectKiroAgentConfigurationPath(sources, client, platform);
    if (!agent.ok) return agent;
  }

  const original = projectRegistration(sources, client, platform);
  if (!original.ok) return original;
  const proposed =
    candidates.size === 0
      ? original
      : projectRegistration(
          sources.map((source) => {
            if (source.scope !== "project" || source.sourcePath === undefined)
              return source;
            const candidate = candidates.get(source.sourcePath)?.replacement;
            return candidate === undefined
              ? source
              : { ...source, ...candidate };
          }),
          client,
          platform,
        );
  if (!proposed.ok) return proposed;
  const { active, document } = proposed.value;
  const last = active.at(-1);
  const baseline = original.value.document;
  const preservesOriginalRegistration =
    candidates.size > 0 &&
    baseline !== undefined &&
    document !== undefined &&
    last !== undefined &&
    baseline.dialect === document.dialect &&
    original.value.active.at(-1)?.source.sourcePath ===
      last.source.sourcePath &&
    clientConfigurationValuesEqual(
      effectiveClientServer(baseline, PRODUCT_IDENTITY.mcpServerKey),
      effectiveClientServer(document, PRODUCT_IDENTITY.mcpServerKey),
    );
  const environment = clientRegistrationEnvironment(document, client, platform);
  let environmentError: ClientConfigurationFileError | undefined;
  if (!environment.ok) {
    const source =
      contributingEnvironmentSource(active, environment.error, platform) ??
      last?.source;
    environmentError = {
      ...invalidEnvironment(
        source?.sourcePath ?? client.configPath,
        environment.error,
        undefined,
        platform,
      ),
      ...(source?.scope === "project" ? { scope: "project" } : {}),
    };
    if (project.mode !== "ownership") return err(environmentError);
  }

  const projectFacts = {
    ...overridingFileFact(active),
    ...upperLayerCaution(upper),
    declarations: active,
    projectInspection: "evaluated" as const,
    ...(project.mode === "ownership"
      ? {
          projectSources: [...projectSources.values()].filter(
            (source) => source !== undefined,
          ),
        }
      : {}),
    ...(preservesOriginalRegistration
      ? { preservesOriginalRegistration: true as const }
      : {}),
    ...(importedRegistration ? { importedRegistration: true as const } : {}),
    ...(environmentError === undefined ? {} : { environmentError }),
    ...(userAliases.length === 0 ? {} : { projectUserAliases: userAliases }),
  };
  if (last === undefined)
    return ok(
      projectViewOfUserRegistration(
        { document, configPath: client.configPath, ...projectFacts },
        "evaluated",
      ),
    );

  const launcher = active.findLast(declaresLauncher) ?? last;
  const activation = active.findLast(declaresActivation) ?? last;
  return ok({
    document,
    configPath: last.source.sourcePath ?? client.configPath,
    scope: last.source.scope ?? "user",
    launcherScope: launcher.source.scope ?? "user",
    launcherConfigPath: launcher.source.sourcePath ?? client.configPath,
    activationScope: activation.source.scope ?? "user",
    activationConfigPath: activation.source.sourcePath ?? client.configPath,
    ...projectFacts,
  });
};

const projectRegistration = (
  sources: readonly ClientConfigurationSource[],
  client: Pick<SetupClient, "format">,
  platform: NodeJS.Platform,
): Result<
  {
    readonly document: ClientConfigurationDocument | undefined;
    readonly active: readonly ServerDeclaration[];
  },
  ClientConfigurationFileError
> => {
  const declarations = serverDeclarations(sources);
  const winning = declarations.at(-1);
  if (
    client.format === "pi" &&
    winning?.source.scope === "project" &&
    isPiPartialServerOverride(winning.entry)
  ) {
    const active = activeDeclarations(declarations, false);
    const override = piProjectOverride(active, winning);
    return override.ok
      ? ok({ document: withPiOverride(sources, active), active })
      : override;
  }
  const document =
    client.format === "opencode" || client.format === "mimo_code"
      ? mergeClientConfigurationDocuments(sources, platform)
      : replacedServerConfiguration(sources);
  const upperAmbiguity = ambiguousOpenCodeUpperRow(document, sources);
  if (upperAmbiguity !== undefined) return err(upperAmbiguity);
  return ok({
    active: activeDeclarations(
      declarations,
      (client.format !== "opencode" && client.format !== "mimo_code") ||
        clientServerRowsReplace(document?.dialect),
    ),
    document,
  });
};

const projectViewOfUserRegistration = (
  user: EffectiveClientRegistrationConfiguration,
  projectInspection: NonNullable<
    EffectiveClientRegistrationConfiguration["projectInspection"]
  >,
): EffectiveClientRegistrationConfiguration => {
  const source = user.declarations.at(-1)?.source.sourcePath;
  const launcher =
    user.declarations.findLast(declaresLauncher)?.source.sourcePath;
  return {
    ...user,
    scope: "user",
    configPath: source ?? user.configPath,
    projectInspection,
    ...(launcher === undefined
      ? {}
      : {
          launcherScope: "user",
          launcherConfigPath: launcher,
        }),
  };
};

export const selectKiroAgentConfigurationPath = (
  sources: readonly ClientConfigurationSource[],
  client: Pick<SetupClient, "configPath">,
  platform: NodeJS.Platform,
): Result<string | undefined, ClientConfigurationFileError> => {
  const distinctAgents = [
    ...new Set(
      sources.flatMap((source) => {
        if (
          source.sourcePath === undefined ||
          !isKiroAgentConfigurationPath(source.sourcePath, platform)
        )
          return [];
        return effectiveClientServer(source, PRODUCT_IDENTITY.mcpServerKey) ===
          undefined
          ? []
          : [source.sourcePath];
      }),
    ),
  ];
  if (distinctAgents.length <= 1) return ok(distinctAgents[0]);
  return err({
    kind: "malformed",
    path: distinctAgents[0] ?? client.configPath,
    scope: "user",
    detail: `Kiro defines ${PRODUCT_IDENTITY.mcpServerKey} in more than one agent file (${distinctAgents.join(", ")}). Kiro loads the selected agent, so the registration stays unchanged until one agent file defines it.`,
  });
};

const readEffectiveUserConfiguration = async (
  client: SetupClient,
  resources: ArtifactResourceScope | undefined,
  platform: NodeJS.Platform,
  mimoProjectImportPath?: string,
): Promise<
  Result<EffectiveClientRegistrationConfiguration, ClientConfigurationFileError>
> => {
  const nativeSources = await readClientConfigurationFiles(
    client,
    resources,
    platform,
  );
  if (!nativeSources.ok) return nativeSources;
  if (client.name === "kiro") {
    const agent = selectKiroAgentConfigurationPath(
      nativeSources.value,
      client,
      platform,
    );
    if (!agent.ok) return agent;
  }
  const nativeDocument = mergeClientConfigurationDocuments(
    nativeSources.value,
    platform,
    client.name === "kiro",
  );
  const declarations = activeDeclarations(
    serverDeclarations(nativeSources.value),
    client.name === "kiro" || clientServerRowsReplace(nativeDocument?.dialect),
  );
  const native = {
    ...overridingFileFact(declarations),
    ...upperLayerCaution(nativeSources.value),
    document: nativeDocument,
    configPath: client.configPath,
    declarations,
  };
  if (
    client.format === "mimo_code" &&
    !declarations.some(declaresLauncher) &&
    (client.claudeImportPaths?.length ?? 0) > 0
  ) {
    const importScope = (path: string): ClientRegistrationScope =>
      client.claudeImportPaths?.includes(path) === true ? "user" : "project";
    const importPaths = [
      ...(declarations.length === 0 ? (client.claudeImportPaths ?? []) : []),
      ...(mimoProjectImportPath === undefined ||
      (client.claudeImportPaths ?? []).includes(mimoProjectImportPath)
        ? []
        : [mimoProjectImportPath]),
    ];
    const imported =
      importPaths.length === 0
        ? ok(undefined)
        : await readMimoCodeClaudeImport(importPaths, resources);
    if (!imported.ok)
      return err({
        kind: "unreadable",
        scope: importScope(imported.error.path),
        ...imported.error,
      });
    if (imported.value !== undefined) {
      const importedDocument = mimoCodeClaudeImportDocument(imported.value);
      const scope = importScope(imported.value.path);
      const source: ClientConfigurationSource = {
        ...importedDocument,
        sourcePath: imported.value.path,
        ...(mimoProjectImportPath === undefined ? {} : { scope }),
      };
      const overrides = new Set(client.openCodeUserOverridePaths);
      const preProject = nativeSources.value.filter(
        ({ inlineOrigin, sourcePath }) =>
          inlineOrigin === undefined &&
          (sourcePath === undefined || !overrides.has(sourcePath)),
      );
      const postProject = nativeSources.value.filter(
        ({ sourcePath }) =>
          sourcePath !== undefined && overrides.has(sourcePath),
      );
      const inline = nativeSources.value.filter(
        ({ inlineOrigin }) => inlineOrigin !== undefined,
      );
      const ordered =
        scope === "project"
          ? [...preProject, source, ...postProject, ...inline]
          : [source, ...preProject, ...postProject, ...inline];
      const document = mergeClientConfigurationDocuments(ordered, platform);
      const mergedDeclarations = activeDeclarations(
        serverDeclarations(ordered),
        false,
      );
      const failure = configurationEnvironmentFailure(client, platform, {
        path: imported.value.path,
        document,
        validation: "effective",
      });
      if (failure !== undefined)
        return err(
          mimoProjectImportPath === undefined ? failure : { ...failure, scope },
        );
      const last = mergedDeclarations.at(-1);
      const launcher = mergedDeclarations.findLast(declaresLauncher) ?? last;
      const activation =
        mergedDeclarations.findLast(declaresActivation) ?? last;
      return ok({
        ...overridingFileFact(mergedDeclarations),
        ...upperLayerCaution(nativeSources.value),
        document,
        configPath:
          declarations.length === 0
            ? imported.value.path
            : (last?.source.sourcePath ?? client.configPath),
        ...(mimoProjectImportPath === undefined
          ? {}
          : {
              scope: last?.source.scope ?? "user",
              ...(scope === "project" || declarations.length > 0
                ? {
                    launcherScope: launcher?.source.scope ?? "user",
                    launcherConfigPath:
                      launcher?.source.sourcePath ?? imported.value.path,
                    activationScope: activation?.source.scope ?? "user",
                    activationConfigPath:
                      activation?.source.sourcePath ?? imported.value.path,
                  }
                : {}),
              projectInspection: "evaluated" as const,
            }),
        importedRegistration: true as const,
        declarations: mergedDeclarations,
      });
    }
  }
  if (client.format === "mimo_code") {
    const failure = configurationEnvironmentFailure(client, platform, {
      path: client.configPath,
      document: nativeDocument,
      validation: "effective",
    });
    if (failure !== undefined) return err(failure);
  }
  const fallbackPath =
    client.format === "zcode" ? client.zcodeFallbackPath : undefined;
  if (
    fallbackPath === undefined ||
    (nativeDocument !== undefined &&
      Object.keys(nativeDocument.servers).length > 0)
  )
    return ok(native);
  const fallbackClient: SetupClient = {
    ...client,
    configPath: fallbackPath,
    configPaths: [fallbackPath],
    format: "zcode_fallback",
  };
  const fallbackSources = await readClientConfigurationFiles(
    fallbackClient,
    resources,
    platform,
  );
  if (!fallbackSources.ok) return fallbackSources;
  const document = mergeClientConfigurationDocuments(
    fallbackSources.value,
    platform,
  );
  return ok(
    document === undefined
      ? native
      : {
          document,
          configPath: fallbackPath,
          declarations: activeDeclarations(
            serverDeclarations(fallbackSources.value),
            false,
          ),
        },
  );
};

const filesystemPathKey = (path: string, platform: NodeJS.Platform): string =>
  platform === "win32"
    ? win32.normalize(path).toLowerCase()
    : posix.normalize(path);

export const projectDocumentFormat = (
  client: Pick<SetupClient, "name" | "format">,
): ClientConfigurationFormat | undefined =>
  client.name === "copilot_cli" ? "copilot_cli_project" : client.format;

const codexProjectDirectory = (
  configPath: string,
  platform: NodeJS.Platform,
): string | undefined => {
  const paths = platform === "win32" ? win32 : posix;
  if (paths.basename(configPath) !== "config.toml") return undefined;
  const folder = paths.dirname(configPath);
  if (paths.basename(folder) !== ".codex") return undefined;
  return paths.dirname(folder);
};

const codexTrustedDirectoryKeys = async (
  sources: readonly ClientConfigurationSource[],
  configPath: string,
  candidateKeys: ReadonlySet<string>,
  platform: NodeJS.Platform,
): Promise<Result<ReadonlySet<string>, ClientConfigurationFileError>> => {
  const projects = sources.find((source) => source.sourcePath === configPath)
    ?.document.projects;
  if (projects === undefined) return ok(new Set());
  if (!isRecord(projects))
    return err({
      kind: "malformed",
      path: configPath,
      scope: "user",
      detail: `Codex project trust in ${configPath} must be a [projects] table.`,
    });
  const trusted = new Set<string>();
  for (const [directory, entry] of Object.entries(projects)) {
    if (!isRecord(entry))
      return err({
        kind: "malformed",
        path: configPath,
        scope: "user",
        detail: `Codex project trust for ${directory} in ${configPath} must be a table.`,
      });
    if (entry.trust_level !== "trusted") continue;
    if (!isQualifiedCallerPath(directory, platform)) continue;
    const lexicalKey = filesystemPathKey(directory, platform);
    trusted.add(lexicalKey);
    if (candidateKeys.size === 0 || candidateKeys.has(lexicalKey)) continue;
    try {
      trusted.add(filesystemPathKey(await realpath(directory), platform));
    } catch {
      // Unrelated or inaccessible old project directories must not block current inspection.
    }
  }
  return ok(trusted);
};

const codexTrustedProjectLayers = async (
  client: Pick<SetupClient, "name" | "configPath">,
  sources: readonly ClientConfigurationSource[],
  layers: readonly PresentProjectSource[],
  platform: NodeJS.Platform,
): Promise<
  Result<readonly PresentProjectSource[], ClientConfigurationFileError>
> => {
  if (client.name !== "codex") return ok(layers);
  const layerEntries: {
    readonly layer: PresentProjectSource;
    readonly keys?: readonly string[];
  }[] = [];
  const candidateKeys = new Set<string>();
  for (const layer of layers) {
    if (layer.userPath !== undefined) {
      layerEntries.push({ layer });
      continue;
    }
    const directory = codexProjectDirectory(layer.path, platform);
    if (directory === undefined) continue;
    const keys = [filesystemPathKey(directory, platform)];
    try {
      keys.push(filesystemPathKey(await realpath(directory), platform));
    } catch (cause: unknown) {
      if (!isEnoentError(cause))
        return err({
          kind: "unreadable",
          path: directory,
          scope: "project",
          detail: `Codex project directory ${directory} could not be inspected: ${errorMessage(cause)}.`,
        });
    }
    for (const key of keys) candidateKeys.add(key);
    layerEntries.push({ layer, keys });
  }
  const trusted = await codexTrustedDirectoryKeys(
    sources,
    client.configPath,
    candidateKeys,
    platform,
  );
  if (!trusted.ok) return trusted;
  const selected: PresentProjectSource[] = [];
  for (const { layer, keys } of layerEntries) {
    if (keys === undefined || keys.some((key) => trusted.value.has(key)))
      selected.push(layer);
  }
  return ok(selected);
};

interface PresentProjectSource {
  readonly path: string;
  readonly userPath?: string;
  readonly aliasesWriteTarget?: true;
}

const presentProjectSources = async (
  client: SetupClient,
  projectDirectory: string,
  platform: NodeJS.Platform,
  writeTarget?: ProjectConfigurationReadOptions["writeTarget"],
): Promise<
  Result<readonly PresentProjectSource[], ClientConfigurationFileError>
> => {
  const physicalPath =
    writeTarget === undefined ? realpath : canonicalCallerPath;
  const keyOf = async (path: string) =>
    filesystemPathKey(await physicalPath(path).catch(() => path), platform);
  const targetKey =
    writeTarget === undefined
      ? undefined
      : filesystemPathKey(writeTarget.transactionPath, platform);
  const userPaths = client.configPaths ?? [client.configPath];
  const user = new Map<string, string>();
  const userKeys = await Promise.all(
    userPaths.map(async (path) => {
      try {
        return {
          path,
          key: filesystemPathKey(await physicalPath(path), platform),
        };
      } catch (cause: unknown) {
        if (
          writeTarget?.allowMissing === true &&
          !(
            cause instanceof Error &&
            "code" in cause &&
            cause.code === "ENOTDIR"
          )
        )
          return { path, cause };
        return { path, key: filesystemPathKey(path, platform) };
      }
    }),
  );
  for (const { path, key, cause } of userKeys) {
    if (key === undefined)
      return err({
        kind: "unreadable",
        path,
        scope: "user",
        detail: `User configuration path ${path} could not be verified before creating project settings: ${errorMessage(cause)}.`,
      });
    user.set(key, path);
  }
  const nativePaths = clientProjectConfigurationPaths(
    client,
    projectDirectory,
    platform,
  );
  if (!nativePaths.ok) return nativePaths;
  const project = new Map<string, PresentProjectSource>();
  for (const candidate of new Set(nativePaths.value)) {
    try {
      await lstat(candidate);
    } catch (cause: unknown) {
      if (!isMissingPathError(cause))
        return err({
          kind: "unreadable",
          path: candidate,
          scope: "project",
          detail: `Project configuration ${candidate} could not be inspected: ${errorMessage(cause)}`,
        });
      if (writeTarget?.allowMissing !== true || candidate !== writeTarget.path)
        continue;
    }
    const key = await keyOf(candidate);
    const userPath = user.get(key);
    project.set(candidate, {
      path: candidate,
      ...(userPath === undefined ? {} : { userPath }),
      ...(key === targetKey ? { aliasesWriteTarget: true } : {}),
    });
  }
  return ok(
    nativePaths.value.flatMap((path) => {
      const source = project.get(path);
      return source === undefined ? [] : [source];
    }),
  );
};

export interface MimoCodeProjectRegistration {
  readonly entry: unknown;
  readonly paths: readonly string[];
}

export const mimoCodeNormalizedEntryDocument = (
  entry: unknown,
): ClientConfigurationDocument => {
  const normalized =
    isRecord(entry) &&
    typeof entry.disabled === "boolean" &&
    entry.enabled === undefined
      ? (({ disabled, ...row }) => ({ ...row, enabled: !disabled }))(entry)
      : entry;
  return {
    document: { mcp: { [PRODUCT_IDENTITY.mcpServerKey]: normalized } },
    servers: { [PRODUCT_IDENTITY.mcpServerKey]: normalized },
    serversPath: ["mcp"],
    dialect: "mimo_code",
    environmentKey: "environment",
    legacyServers: {},
  };
};

const mimoCodeOwnedLocalEntry = (
  entry: unknown,
  owned: (entry: unknown) => boolean,
): boolean =>
  isRecord(entry) &&
  (entry.type === undefined || entry.type === "local") &&
  !Object.hasOwn(entry, "url") &&
  owned(entry);

export const mimoCodeNativeRegistration = (
  sources: readonly ClientConfigurationSource[],
): { readonly row: boolean; readonly launcher: boolean } => {
  const declarations = serverDeclarations(sources);
  return {
    row: declarations.length > 0,
    launcher: declarations.some(declaresLauncher),
  };
};

export const withoutMimoCodeProjectOverrides = (
  desired: Record<string, unknown>,
  projectEntry: unknown,
  targetEntry: unknown,
  platform: NodeJS.Platform,
): Record<string, unknown> => {
  if (!isRecord(projectEntry)) return desired;
  const target = isRecord(targetEntry) ? targetEntry : {};
  const result = { ...desired };
  for (const key of Object.keys(projectEntry)) {
    if (key === "type" || key === "command" || key === "url") continue;
    const projectValue = projectEntry[key];
    if (
      key === "environment" &&
      isRecord(projectValue) &&
      isRecord(result.environment)
    ) {
      const targetEnvironment = isRecord(target.environment)
        ? target.environment
        : {};
      const projectNames = new Set(
        Object.keys(projectValue).map((name) => environmentKey(name, platform)),
      );
      const targetNames = new Set(
        Object.keys(targetEnvironment).map((name) =>
          environmentKey(name, platform),
        ),
      );
      const environment = Object.fromEntries(
        Object.entries(result.environment).filter(
          ([name]) =>
            !projectNames.has(environmentKey(name, platform)) ||
            targetNames.has(environmentKey(name, platform)),
        ),
      );
      if (Object.keys(environment).length === 0) delete result.environment;
      else result.environment = environment;
      continue;
    }
    if (key === "enabled" || key === "disabled") {
      if (
        !Object.hasOwn(target, "enabled") &&
        !Object.hasOwn(target, "disabled")
      ) {
        delete result.enabled;
        delete result.disabled;
      }
      continue;
    }
    if (!Object.hasOwn(target, key)) delete result[key];
  }
  return result;
};

const mimoCodeNativeEntry = (
  entry: Record<string, unknown>,
): Record<string, unknown> => {
  const { disabled: _disabled, ...row } = entry;
  return row;
};

export const mergeMimoCodeNativeEntryLayers = (
  lower: Record<string, unknown>,
  upper: Record<string, unknown>,
  platform: NodeJS.Platform,
): Record<string, unknown> => {
  const merged = mergeClientConfigurationDocuments(
    [
      mimoCodeNormalizedEntryDocument(mimoCodeNativeEntry(lower)),
      mimoCodeNormalizedEntryDocument(mimoCodeNativeEntry(upper)),
    ],
    platform,
  );
  const entry =
    merged === undefined
      ? undefined
      : effectiveClientServer(merged, PRODUCT_IDENTITY.mcpServerKey);
  if (!isRecord(entry)) return { ...lower, ...upper };
  if (typeof entry.disabled !== "boolean" || entry.enabled !== undefined)
    return entry;
  const { disabled, ...row } = entry;
  return { ...row, enabled: !disabled };
};

export interface MimoCodeBaselineWrite {
  readonly client: SetupClient;
  readonly refreshClient?: SetupClient;
  readonly refusal?: string;
}

export const mimoCodeEarlierUserOverrideEntry = (
  client: Pick<
    SetupClient,
    "configPath" | "configPaths" | "openCodeUserOverridePaths"
  >,
  sources: readonly ClientConfigurationSource[],
  platform: NodeJS.Platform,
): unknown => {
  const overrides = new Set(client.openCodeUserOverridePaths ?? []);
  if (!overrides.has(client.configPath)) return undefined;
  const writeIndex = (client.configPaths ?? []).indexOf(client.configPath);
  const earlier = sources.filter(
    ({ sourcePath }) =>
      sourcePath !== undefined &&
      overrides.has(sourcePath) &&
      (client.configPaths ?? []).indexOf(sourcePath) < writeIndex,
  );
  const merged = mergeClientConfigurationDocuments(earlier, platform);
  return merged === undefined
    ? undefined
    : effectiveClientServer(merged, PRODUCT_IDENTITY.mcpServerKey);
};

const mimoCodeRemoteTransportRefusal = (
  client: Pick<SetupClient, "configPath" | "configPaths">,
  writePath: string,
  sources: readonly ClientConfigurationSource[],
): string | undefined => {
  const paths = client.configPaths ?? [client.configPath];
  const writeIndex = paths.indexOf(writePath);
  if (writeIndex < 0) return undefined;
  const layers = sources.flatMap((source) => {
    const path = source.sourcePath;
    const index = path === undefined ? -1 : paths.indexOf(path);
    if (path === undefined || index < 0 || index > writeIndex) return [];
    const entry = effectiveClientServer(source, PRODUCT_IDENTITY.mcpServerKey);
    return isRecord(entry) ? [{ path, entry }] : [];
  });
  const target = layers.findLast(({ path }) => path === writePath)?.entry;
  if (
    target !== undefined &&
    Object.hasOwn(target, "command") &&
    !Object.hasOwn(target, "url") &&
    (target.type === undefined || target.type === "local")
  )
    return undefined;
  const urlLayer = layers.findLast(({ entry }) => Object.hasOwn(entry, "url"));
  const typeLayer = layers.findLast(({ entry }) =>
    Object.hasOwn(entry, "type"),
  );
  const declaring =
    urlLayer ??
    (typeLayer !== undefined && typeLayer.entry.type !== "local"
      ? typeLayer
      : undefined);
  if (declaring === undefined) return undefined;
  return `MiMo Code user configuration in ${declaring.path} defines the "${PRODUCT_IDENTITY.mcpServerKey}" registration with a non-local transport, so writing ${writePath} would replace that registration instead of repairing REA's local entry. Rename or remove the "${PRODUCT_IDENTITY.mcpServerKey}" registration in ${declaring.path}, then rerun.`;
};

const mimoCodeEarlierOverrideRefusal = ({
  client,
  writePath,
  sources,
  platform,
  owned,
}: {
  readonly client: SetupClient;
  readonly writePath: string;
  readonly sources: readonly ClientConfigurationSource[];
  readonly platform: NodeJS.Platform;
  readonly owned: (entry: unknown) => boolean;
}): string | undefined => {
  const overrides = new Set(client.openCodeUserOverridePaths ?? []);
  const writeIndex = (client.configPaths ?? []).indexOf(writePath);
  const target = sources.find(({ sourcePath }) => sourcePath === writePath);
  const targetEntry =
    target === undefined
      ? undefined
      : effectiveClientServer(target, PRODUCT_IDENTITY.mcpServerKey);
  if (
    isRecord(targetEntry) &&
    (Object.hasOwn(targetEntry, "command") || Object.hasOwn(targetEntry, "url"))
  )
    return undefined;
  const earlierLaunchers = sources
    .filter(
      ({ sourcePath }) =>
        sourcePath !== undefined &&
        overrides.has(sourcePath) &&
        (client.configPaths ?? []).indexOf(sourcePath) < writeIndex,
    )
    .filter((source) => {
      const entry = effectiveClientServer(
        source,
        PRODUCT_IDENTITY.mcpServerKey,
      );
      return (
        isRecord(entry) &&
        (Object.hasOwn(entry, "command") || Object.hasOwn(entry, "url"))
      );
    })
    .map(({ sourcePath }) => sourcePath)
    .filter((path): path is string => path !== undefined);
  if (earlierLaunchers.length === 0) return undefined;
  const merged = mergeClientConfigurationDocuments(
    sources.filter(
      ({ sourcePath }) =>
        sourcePath === undefined ||
        !overrides.has(sourcePath) ||
        (client.configPaths ?? []).indexOf(sourcePath) <= writeIndex,
    ),
    platform,
  );
  const entry =
    merged === undefined
      ? undefined
      : effectiveClientServer(merged, PRODUCT_IDENTITY.mcpServerKey);
  if (mimoCodeOwnedLocalEntry(entry, owned)) return undefined;
  return `MiMo Code user configuration in ${earlierLaunchers.join(", ")} defines the "${PRODUCT_IDENTITY.mcpServerKey}" registration and loads after the global configuration, so writing ${writePath} would replace that registration instead of repairing REA's local entry. Rename or remove the "${PRODUCT_IDENTITY.mcpServerKey}" registration in ${earlierLaunchers.join(", ")}, then rerun.`;
};

export const mimoCodeBaselineWriteClient = async (
  client: SetupClient,
  explicitEnvironment: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
  owned: (entry: unknown) => boolean,
  resources?: ArtifactResourceScope,
): Promise<Result<MimoCodeBaselineWrite, ClientConfigurationFileError>> => {
  const overrides = new Set(client.openCodeUserOverridePaths ?? []);
  if (client.format !== "mimo_code") return ok({ client });
  if (!overrides.has(client.configPath)) {
    if (client.configPathError !== undefined) return ok({ client });
    const files = await readClientConfigurationFiles(
      client,
      resources,
      platform,
      { writeOverrides: explicitEnvironment },
    );
    if (!files.ok) return files;
    const refusal = mimoCodeRemoteTransportRefusal(
      client,
      client.configPath,
      files.value,
    );
    return ok(refusal === undefined ? { client } : { client, refusal });
  }
  const lowerPath = (client.configPaths ?? [])
    .filter((path) => !overrides.has(path))
    .at(-1);
  if (lowerPath === undefined) return ok({ client });
  const project = await readMimoCodeProjectRegistration(
    client,
    process.cwd(),
    platform,
    resources,
  );
  if (!project.ok) return project;
  const files = await readClientConfigurationFiles(
    client,
    resources,
    platform,
    { writeOverrides: explicitEnvironment },
  );
  if (!files.ok) return files;
  const sources = files.value;
  const remote = mimoCodeRemoteTransportRefusal(
    client,
    client.configPath,
    sources,
  );
  if (remote !== undefined) return ok({ client, refusal: remote });
  if (project.value === undefined) {
    const refusal = mimoCodeEarlierOverrideRefusal({
      client,
      writePath: client.configPath,
      sources,
      platform,
      owned,
    });
    return ok(refusal === undefined ? { client } : { client, refusal });
  }
  const native = mimoCodeNativeRegistration(sources);
  const imported = native.launcher
    ? ok(undefined)
    : await readApplicableMimoCodeClaudeImport(
        client,
        process.cwd(),
        platform,
        resources,
        native.row,
      );
  if (!imported.ok) return imported;
  const writeIndex = (client.configPaths ?? []).indexOf(client.configPath);
  const lowerSources = sources.filter(
    ({ sourcePath }) => sourcePath !== undefined && !overrides.has(sourcePath),
  );
  const earlierOverrides = sources.filter(
    ({ sourcePath }) =>
      sourcePath !== undefined &&
      overrides.has(sourcePath) &&
      (client.configPaths ?? []).indexOf(sourcePath) < writeIndex,
  );
  const target = sources.find(
    ({ sourcePath }) => sourcePath === client.configPath,
  );
  const importDocument =
    imported.value === undefined
      ? []
      : [mimoCodeClaudeImportDocument(imported.value)];
  const importIsHome =
    imported.value !== undefined &&
    (client.claudeImportPaths ?? []).includes(imported.value.path);
  const merged = mergeClientConfigurationDocuments(
    [
      ...(importIsHome ? importDocument : []),
      ...lowerSources,
      ...(importIsHome ? [] : importDocument),
      ...earlierOverrides,
      ...(target === undefined ? [] : [target]),
    ],
    platform,
  );
  const mergedEntry =
    merged === undefined
      ? undefined
      : effectiveClientServer(merged, PRODUCT_IDENTITY.mcpServerKey);
  const baselineEnvironment = mergeRegistrationEnvironment(
    isRecord(mergedEntry) && isRecord(mergedEntry.environment)
      ? (mergedEntry.environment as Record<string, string>)
      : {},
    explicitEnvironment,
    platform,
  ).values;
  const baseline: Record<string, unknown> = {
    ...(isRecord(mergedEntry) ? mergedEntry : {}),
    ...(Object.keys(baselineEnvironment).length === 0
      ? {}
      : { environment: baselineEnvironment }),
  };
  if (Object.keys(baseline).length === 0) return ok({ client });
  const targetEntry =
    target === undefined
      ? undefined
      : effectiveClientServer(target, PRODUCT_IDENTITY.mcpServerKey);
  const filtered = withoutMimoCodeProjectOverrides(
    baseline,
    project.value.entry,
    targetEntry,
    platform,
  );
  const filteredEnvironment = new Map(
    isRecord(filtered.environment)
      ? Object.entries(filtered.environment).map(
          ([name, value]) => [environmentKey(name, platform), value] as const,
        )
      : [],
  );
  const dropped: readonly (readonly [string, unknown])[] = [
    ...Object.entries(baseline).filter(
      ([key, value]) =>
        key !== "environment" &&
        !(key === "enabled" && value === true) &&
        !(key === "disabled" && value === false) &&
        !clientConfigurationValuesEqual(filtered[key], value),
    ),
    ...(isRecord(baseline.environment)
      ? Object.entries(baseline.environment)
          .filter(
            ([name, value]) =>
              !clientConfigurationValuesEqual(
                filteredEnvironment.get(environmentKey(name, platform)),
                value,
              ),
          )
          .map(([name, value]) => [`environment.${name}`, value] as const)
      : []),
  ];
  if (dropped.length === 0) return ok({ client });
  if (
    isRecord(project.value.entry) &&
    (Object.hasOwn(project.value.entry, "command") ||
      Object.hasOwn(project.value.entry, "url"))
  ) {
    const projectMerged = mergeClientConfigurationDocuments(
      [
        ...lowerSources,
        mimoCodeNormalizedEntryDocument(project.value.entry),
        ...earlierOverrides,
      ],
      platform,
    );
    const projectEntry =
      projectMerged === undefined
        ? undefined
        : effectiveClientServer(projectMerged, PRODUCT_IDENTITY.mcpServerKey);
    if (!mimoCodeOwnedLocalEntry(projectEntry, owned)) return ok({ client });
  }
  const postProjectLaunchers = [
    ...earlierOverrides,
    ...(target === undefined ? [] : [target]),
  ]
    .filter((source) => {
      const entry = effectiveClientServer(
        source,
        PRODUCT_IDENTITY.mcpServerKey,
      );
      return (
        isRecord(entry) &&
        (Object.hasOwn(entry, "command") || Object.hasOwn(entry, "url"))
      );
    })
    .map(({ sourcePath }) => sourcePath)
    .filter((path): path is string => path !== undefined);
  if (
    postProjectLaunchers.length > 0 &&
    !mimoCodeOwnedLocalEntry(mergedEntry, owned)
  )
    return ok({
      client,
      refusal: `MiMo Code user configuration in ${postProjectLaunchers.join(", ")} defines the "${PRODUCT_IDENTITY.mcpServerKey}" registration and loads after project configuration, so the local registration saved below it would not be the one MiMo Code uses. Rename or remove the "${PRODUCT_IDENTITY.mcpServerKey}" registration in ${postProjectLaunchers.join(", ")}, then rerun.`,
    });
  if (targetEntry === undefined) {
    const earlierPath = earlierOverrides.findLast(
      (source) =>
        effectiveClientServer(source, PRODUCT_IDENTITY.mcpServerKey) !==
        undefined,
    )?.sourcePath;
    return ok({
      client: { ...client, configPath: lowerPath },
      ...(earlierPath === undefined ||
      !mimoCodeOwnedLocalEntry(mergedEntry, owned)
        ? {}
        : { refreshClient: { ...client, configPath: earlierPath } }),
    });
  }
  const lowerMerged = mergeClientConfigurationDocuments(lowerSources, platform);
  const lowerEntry =
    lowerMerged === undefined
      ? undefined
      : effectiveClientServer(lowerMerged, PRODUCT_IDENTITY.mcpServerKey);
  const lowerEnvironment = new Map(
    isRecord(lowerEntry) && isRecord(lowerEntry.environment)
      ? Object.entries(lowerEntry.environment).map(
          ([name, value]) => [environmentKey(name, platform), value] as const,
        )
      : [],
  );
  const persistedBelow = dropped.every(([key, value]) => {
    if (!isRecord(lowerEntry)) return false;
    if (key.startsWith("environment."))
      return clientConfigurationValuesEqual(
        lowerEnvironment.get(
          environmentKey(key.slice("environment.".length), platform),
        ),
        value,
      );
    return clientConfigurationValuesEqual(lowerEntry[key], value);
  });
  return ok(
    persistedBelow
      ? { client }
      : { client: { ...client, configPath: lowerPath }, refreshClient: client },
  );
};

export const readMimoCodeProjectRegistration = async (
  client: SetupClient,
  projectDirectory: string,
  platform: NodeJS.Platform,
  resources?: ArtifactResourceScope,
): Promise<
  Result<MimoCodeProjectRegistration | undefined, ClientConfigurationFileError>
> => {
  const paths = await presentProjectSources(client, projectDirectory, platform);
  if (!paths.ok) return paths;
  const sources: ProjectConfigurationSource[] = [];
  for (const { path, userPath } of paths.value) {
    if (userPath !== undefined) continue;
    const configuration = await readConfigurationFile(
      path,
      projectDocumentFormat(client),
      resources,
    );
    if (!configuration.ok)
      return err({ scope: "project", ...configuration.error });
    if (
      configuration.value !== undefined &&
      effectiveClientServer(
        configuration.value,
        PRODUCT_IDENTITY.mcpServerKey,
      ) !== undefined
    )
      sources.push({
        ...configuration.value,
        sourcePath: path,
        scope: "project",
      });
  }
  if (sources.length === 0) return ok(undefined);
  const document = mergeClientConfigurationDocuments(sources, platform);
  return ok({
    entry:
      document === undefined
        ? undefined
        : effectiveClientServer(document, PRODUCT_IDENTITY.mcpServerKey),
    paths: sources.map(({ sourcePath }) => sourcePath),
  });
};

const nativeProjectRegistrationPresent = async (
  client: SetupClient,
  projectDirectory: string,
  platform: NodeJS.Platform,
  resources?: ArtifactResourceScope,
): Promise<Result<boolean, ClientConfigurationFileError>> => {
  const registration = await readMimoCodeProjectRegistration(
    client,
    projectDirectory,
    platform,
    resources,
  );
  return registration.ok ? ok(registration.value !== undefined) : registration;
};

export const mimoCodePostProjectWriteBlocker = async ({
  client,
  writePath,
  sources,
  projectDirectory,
  platform,
  owned,
  resources,
}: {
  readonly client: SetupClient;
  readonly writePath: string;
  readonly sources: readonly ClientConfigurationSource[];
  readonly projectDirectory: string;
  readonly platform: NodeJS.Platform;
  readonly owned: (entry: unknown) => boolean;
  readonly resources?: ArtifactResourceScope | undefined;
}): Promise<Result<string | undefined, ClientConfigurationFileError>> => {
  if (client.format !== "mimo_code") return ok(undefined);
  const remote = mimoCodeRemoteTransportRefusal(client, writePath, sources);
  if (remote !== undefined) return ok(remote);
  if (!(client.openCodeUserOverridePaths ?? []).includes(writePath))
    return ok(undefined);
  const target = sources.find(({ sourcePath }) => sourcePath === writePath);
  const targetEntry =
    target === undefined
      ? undefined
      : effectiveClientServer(target, PRODUCT_IDENTITY.mcpServerKey);
  if (
    isRecord(targetEntry) &&
    (Object.hasOwn(targetEntry, "command") || Object.hasOwn(targetEntry, "url"))
  )
    return ok(undefined);
  const project = await readMimoCodeProjectRegistration(
    client,
    projectDirectory,
    platform,
    resources,
  );
  if (!project.ok) return project;
  if (project.value === undefined)
    return ok(
      mimoCodeEarlierOverrideRefusal({
        client,
        writePath,
        sources,
        platform,
        owned,
      }),
    );
  const overrides = new Set(client.openCodeUserOverridePaths);
  const writeIndex = (client.configPaths ?? []).indexOf(writePath);
  const preceding = sources.filter(
    ({ sourcePath }) =>
      sourcePath !== undefined &&
      sourcePath !== writePath &&
      (!overrides.has(sourcePath) ||
        (client.configPaths ?? []).indexOf(sourcePath) < writeIndex),
  );
  const merged = mergeClientConfigurationDocuments(
    [
      ...preceding.filter(
        ({ sourcePath }) =>
          sourcePath === undefined || !overrides.has(sourcePath),
      ),
      mimoCodeNormalizedEntryDocument(project.value.entry),
      ...preceding.filter(
        ({ sourcePath }) =>
          sourcePath !== undefined && overrides.has(sourcePath),
      ),
    ],
    platform,
  );
  const entry =
    merged === undefined
      ? undefined
      : effectiveClientServer(merged, PRODUCT_IDENTITY.mcpServerKey);
  if (mimoCodeOwnedLocalEntry(entry, owned)) return ok(undefined);
  if (
    isRecord(entry) &&
    !Object.hasOwn(entry, "command") &&
    !Object.hasOwn(entry, "url")
  ) {
    if (mimoCodeNativeRegistration(sources).row) return ok(undefined);
    const home = await readMimoCodeClaudeImport(
      client.claudeImportPaths ?? [],
      resources,
    );
    if (!home.ok)
      return err({ kind: "unreadable", scope: "user", ...home.error });
    if (home.value === undefined || owned(home.value.entry))
      return ok(undefined);
    return ok(
      `MiMo Code imports the "${PRODUCT_IDENTITY.mcpServerKey}" registration from Claude Code settings in ${home.value.path}, and that registration is not REA-owned, so writing ${writePath} would shadow it with a native entry. Rename or remove that registration in ${home.value.path}, then rerun.`,
    );
  }
  return ok(
    `MiMo Code project configuration in ${project.value.paths.join(", ")} defines the "${PRODUCT_IDENTITY.mcpServerKey}" registration, and ${writePath} loads after project configuration, so writing it would override that registration. Rename or remove the "${PRODUCT_IDENTITY.mcpServerKey}" registration in ${project.value.paths.join(", ")}, then rerun.`,
  );
};

export const readApplicableMimoCodeClaudeImport = async (
  client: SetupClient,
  projectDirectory: string,
  platform: NodeJS.Platform,
  resources?: ArtifactResourceScope,
  nativeUserRow = false,
): Promise<
  Result<MimoCodeClaudeImport | undefined, ClientConfigurationFileError>
> => {
  if (
    client.format !== "mimo_code" ||
    (client.claudeImportPaths?.length ?? 0) === 0
  )
    return ok(undefined);
  const native = await nativeProjectRegistrationPresent(
    client,
    projectDirectory,
    platform,
    resources,
  );
  if (!native.ok) return native;
  const homePaths = nativeUserRow ? [] : (client.claudeImportPaths ?? []);
  const importPaths = native.value
    ? homePaths
    : mimoCodeClaudeImportPaths(homePaths, projectDirectory, platform);
  if (importPaths.length === 0) return ok(undefined);
  const imported = await readMimoCodeClaudeImport(importPaths, resources);
  if (imported.ok) return imported;
  return err({
    kind: "unreadable",
    path: imported.error.path,
    detail: imported.error.detail,
    ...(imported.error.cleanupFailure === undefined
      ? {}
      : { cleanupFailure: imported.error.cleanupFailure }),
    scope: (client.claudeImportPaths ?? []).includes(imported.error.path)
      ? "user"
      : "project",
  });
};

export const readShadowedMimoCodeHomeClaudeImport = async (
  client: SetupClient,
  imported: MimoCodeClaudeImport | undefined,
  resources?: ArtifactResourceScope,
): Promise<
  Result<MimoCodeClaudeImport | undefined, ClientConfigurationFileError>
> => {
  if (
    imported === undefined ||
    (client.claudeImportPaths ?? []).includes(imported.path)
  )
    return ok(undefined);
  const home = await readMimoCodeClaudeImport(
    client.claudeImportPaths ?? [],
    resources,
  );
  return home.ok
    ? home
    : err({ kind: "unreadable", scope: "user", ...home.error });
};

const readPiTrustDocument = async (
  path: string,
  resources: ArtifactResourceScope | undefined,
): Promise<
  Result<Record<string, unknown> | undefined, ClientConfigurationFileError>
> => {
  const text = await readConfigurationText(path, resources);
  if (!text.ok) return text;
  if (text.value === undefined) return ok(undefined);
  try {
    const parsed: unknown = JSON.parse(text.value.replace(/^\uFEFF/u, ""));
    if (isRecord(parsed)) return ok(parsed);
    throw new TypeError("expected a JSON object");
  } catch (cause: unknown) {
    return err({
      kind: "malformed",
      path,
      scope: "project",
      detail: `Pi trust configuration in ${path} is malformed: ${errorMessage(cause)}`,
    });
  }
};

const isPiProjectTrusted = async (
  settings: SetupClient["piSettings"],
  projectDirectory: string,
  platform: NodeJS.Platform,
  resources: ArtifactResourceScope | undefined,
): Promise<Result<boolean, ClientConfigurationFileError>> => {
  if (settings === undefined) return ok(false);
  const trust = await readPiTrustDocument(settings.trustPath, resources);
  if (!trust.ok) return trust;
  const paths = platform === "win32" ? win32 : posix;
  let current = await realpath(projectDirectory).catch(() => projectDirectory);
  if (trust.value !== undefined) {
    const records = Object.entries(trust.value);
    for (;;) {
      const identity = filesystemPathKey(current, platform);
      const entry = records.find(
        ([path, decision]) =>
          typeof decision === "boolean" &&
          isQualifiedCallerPath(path, platform) &&
          filesystemPathKey(path, platform) === identity,
      );
      if (entry !== undefined) return ok(entry[1] === true);
      const parent = paths.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  const configuration = await readPiTrustDocument(
    settings.settingsPath,
    resources,
  );
  return configuration.ok
    ? ok(configuration.value?.defaultProjectTrust === "always")
    : configuration;
};

interface ServerDeclaration {
  readonly source: ClientConfigurationSource;
  readonly entry: unknown;
}

const declaresLauncher = ({ entry }: ServerDeclaration): boolean =>
  isRecord(entry) &&
  (Object.hasOwn(entry, "command") || Object.hasOwn(entry, "url"));

const serverDeclarations = (
  sources: readonly ClientConfigurationSource[],
): readonly ServerDeclaration[] =>
  sources.flatMap((source) => {
    const entry = effectiveClientServer(source, PRODUCT_IDENTITY.mcpServerKey);
    return entry === undefined ? [] : [{ source, entry }];
  });

const activeDeclarations = (
  declarations: readonly ServerDeclaration[],
  wholeRows: boolean,
): readonly ServerDeclaration[] =>
  wholeRows
    ? declarations.slice(-1)
    : declarations.slice(
        Math.max(
          0,
          declarations.findLastIndex(({ entry }) => !isRecord(entry)),
        ),
      );

export const contributingRegistrationSource = (
  { declarations }: EffectiveClientRegistrationConfiguration,
  error: ConfigurationError,
): ClientConfigurationSource | undefined => {
  const last = declarations.at(-1);
  if (last === undefined || !isRecord(last.entry)) return last?.source;
  const fields = new Set(
    error.settings.map(({ setting }) => setting.split(".")[0]),
  );
  return (
    declarations.findLast(
      ({ entry }) =>
        isRecord(entry) && Object.keys(entry).some((key) => fields.has(key)),
    ) ??
    declarations.findLast(declaresLauncher) ??
    last
  ).source;
};

const contributingEnvironmentSource = (
  declarations: readonly ServerDeclaration[],
  error: ConfigurationError,
  platform: NodeJS.Platform,
): ClientConfigurationSource | undefined => {
  const normalize = (name: string): string =>
    platform === "win32" ? name.toUpperCase() : name;
  const keys =
    error instanceof ClientRegistrationEnvironmentShapeError
      ? error.invalidKeys
      : error.settings.map(({ setting }) => setting);
  const rejected = new Set(keys.map(normalize));
  const invalidMap =
    error instanceof ClientRegistrationEnvironmentShapeError &&
    keys.length === 0;
  return declarations.findLast(({ source, entry }) => {
    if (!isRecord(entry) || !Object.hasOwn(entry, source.environmentKey))
      return false;
    if (invalidMap) return true;
    const environment = entry[source.environmentKey];
    return (
      isRecord(environment) &&
      Object.keys(environment).some((key) => rejected.has(normalize(key)))
    );
  })?.source;
};

const replacedServerConfiguration = (
  sources: readonly ClientConfigurationDocument[],
): ClientConfigurationDocument | undefined => {
  const last = sources.at(-1);
  if (last === undefined) return undefined;
  const servers = Object.fromEntries(sources.flatMap(effectiveServerEntries));
  return {
    ...last,
    dialect: clientWriteDialect(last.dialect, sources),
    servers,
    legacyServers: {},
  };
};

const isPiPartialServerOverride = (
  entry: unknown,
): entry is Record<string, unknown> =>
  isRecord(entry) &&
  !["command", "url", "type"].some((key) => Object.hasOwn(entry, key));

const piProjectOverride = (
  active: readonly ServerDeclaration[],
  project: ServerDeclaration,
): Result<void, ClientConfigurationFileError> => {
  if (!isRecord(project.entry) || project.source.sourcePath === undefined)
    return ok(undefined);
  const allowed = ["enabled", "exposure", "toolExposure"];
  const invalid = Object.keys(project.entry).filter(
    (key) => !allowed.includes(key),
  );
  let reason: string | undefined;
  if (invalid.length > 0)
    reason = `a flags-only override may only set ${allowed.join(", ")}; found ${invalid.join(", ")}`;
  else if (!isRecord(active.at(-2)?.entry))
    reason = "a flags-only override requires an existing user-level server";
  if (reason === undefined) return ok(undefined);
  return err({
    kind: "malformed",
    path: project.source.sourcePath,
    scope: "project",
    detail: `Invalid Pi project REA server in ${project.source.sourcePath}: ${reason}.`,
  });
};

const withPiOverride = (
  sources: readonly ClientConfigurationSource[],
  declarations: readonly ServerDeclaration[],
): ClientConfigurationDocument | undefined => {
  const document = replacedServerConfiguration(sources);
  if (document === undefined) return document;
  const base = declarations.at(-2)?.entry;
  const project = declarations.at(-1)?.entry;
  if (!isRecord(base) || !isRecord(project)) return document;
  return {
    ...document,
    servers: {
      ...document.servers,
      [PRODUCT_IDENTITY.mcpServerKey]: { ...base, ...project },
    },
  };
};
