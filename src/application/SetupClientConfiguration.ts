import type { ArtifactResourceScope } from "../resources/index.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { readClientPolicyBlock } from "./GeminiClientSettings.js";
import {
  throwCleanupFailure,
  readClientConfigurationFiles,
  selectKiroAgentConfigurationPath,
  inlineRegistrationEnvironment,
  inlineRegistrationOrigins,
  inlineCaution,
  inlineRegistrationOverride,
  clientConfigurationForWrite,
  clientWriteDialect,
  effectiveClientConfiguration,
  mergeMimoCodeNativeEntryLayers,
  mimoCodeBaselineWriteClient,
  mimoCodeEarlierUserOverrideEntry,
  mimoCodeNativeRegistration,
  mimoCodePostProjectWriteBlocker,
  readApplicableMimoCodeClaudeImport,
  readMimoCodeProjectRegistration,
  readShadowedMimoCodeHomeClaudeImport,
  readConfigurationText,
  withoutMimoCodeProjectOverrides,
  type ClientConfigurationSource,
  type ClientConfigurationFileError,
  type MimoCodeBaselineWrite,
} from "./ClientConfigurationFiles.js";
import { err, ok, type Result } from "../domain/result.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import {
  effectiveClientServer,
  clientServerListedDisabled,
  clientServerPath,
  legacyClientServer,
  legacyClientServerPath,
  shadowedClientServers,
  OMP_DISABLED_SERVERS_KEY,
  parseClientConfiguration,
  serializeClientConfiguration,
  withClientServers,
  type ClientConfigurationDocument,
  type ClientInlineConfiguration,
  type ClientRegistrationDialect,
} from "./ClientConfigurationDocument.js";
import { GROK_DISABLED_SERVERS_KEY } from "./ClientConfigurationToml.js";
import { clientConfigurationValuesEqual } from "./ClientConfigurationValues.js";
import { DISCOVERED_REGISTRATION_SETTINGS } from "./SetupRegistrationEnvironment.js";
import { registrationEnvironmentProposal } from "./UserConfigurationLocation.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { dshDocument, DshCordisDocument } from "./DshCordisPatch.js";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  ClientPrivateProfileError,
  PRIVATE_PROFILE_MODES,
  privateProfileModesCurrent,
  securePrivateDirectory,
} from "./ClientPrivateProfile.js";
import { RegularFileChangedError } from "../filesystem/RegularFile.js";
import { withClientConfigurationTransaction } from "./ClientConfigurationTransaction.js";
import { isClientConfigurationCleanupFailure } from "./ClientConfigurationCleanup.js";
import {
  ClientConfigurationPublication,
  ClientConfigurationWriteError,
} from "./ClientConfigurationPublication.js";
import {
  clientRegistrationEnvironment,
  clientRegistrationEnvironmentDetailsWithBudget,
  type ProviderRequestBudgetResolver,
} from "./ClientRegistrationEnvironment.js";

import {
  clientRegistrationOwnership,
  clientRegistrationOwnershipRemediation,
  refreshClientRegistration,
} from "./ClientRegistration.js";

import { PRODUCT_IDENTITY } from "../identity.js";
import { currentClientRegistrationCommand } from "./ClientRegistrationIdentity.js";
import {
  isEnoentError,
  resolveClientConfigTransactionPath,
} from "./ClientConfigPath.js";
import { packageReadTargetChanged } from "../filesystem/MsixPackageStorage.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import {
  readRegularFileText,
  readRegularFileTextSnapshot,
  InvalidUtf8FileError,
} from "../process/RegularFileRead.js";
import {
  preserveCurrentRecoveryBackup,
  selectCurrentRecoveryBackup,
} from "./SetupRecoveryBackup.js";
import { preservePrivateRecoveryBackup } from "./ClientRegistrationBackup.js";
import type {
  ClientConfigurationInspection,
  ClientConfigurationPartialWrite,
  ClientConfigurationResult,
  SetupActionTarget,
  SetupProviderEnvironment,
} from "./SetupTypes.js";
import {
  clientDeadlines,
  registrationWriteBlocker,
  type SetupClient,
} from "./SupportedClients.js";
import { planClientDeadlines } from "./ClientDeadlines.js";
import {
  mimoCodeClaudeImportDocument,
  mimoCodeImportScopeConflict,
  type MimoCodeClaudeImport,
} from "./MimoCodeClaudeImport.js";
import type { McpToolTimeoutInputs } from "../config/mcpStartupPolicy.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { isRecord } from "../kernel/isRecord.js";

export class ClientConfigurationPartialWriteFailure extends RegularFileCleanupFailure<unknown> {
  readonly cleanupOwner: unknown;
  readonly cleanupLease: unknown;
  constructor(
    failure: RegularFileCleanupFailure,
    readonly partialWrite: ClientConfigurationPartialWrite,
  ) {
    super({ ...failure });
    this.cleanupOwner = Reflect.get(failure, "cleanupOwner");
    this.cleanupLease = Reflect.get(failure, "cleanupLease");
  }
}

export class ClientConfigurationCleanupRollbackFailure extends RegularFileCleanupFailure<string> {
  constructor(
    failure: RegularFileCleanupFailure<string>,
    readonly configurationFailure: Extract<
      ClientConfigurationResult,
      { readonly status: "failed" }
    >,
  ) {
    super({
      ...failure,
      cleanupCause: new AggregateError(
        [failure.cleanupCause, configurationFailure],
        `Configuration readback cleanup and rollback failed: ${failure.path}`,
      ),
    });
  }
}

const kiroRegistrationClient = async (
  client: SetupClient,
  platform: NodeJS.Platform,
): Promise<Result<SetupClient, string>> => {
  if (client.name !== "kiro") return ok(client);
  const files = await readClientConfigurationFiles(client, undefined, platform);
  if (!files.ok) {
    throwCleanupFailure(files.error);
    return err(files.error.detail);
  }
  const agent = selectKiroAgentConfigurationPath(files.value, client, platform);
  if (!agent.ok) return err(agent.error.detail);
  const target = agent.value ?? client.configPath;
  return ok(
    target === client.configPath &&
      (client.configPaths === undefined ||
        (client.configPaths.length === 1 && client.configPaths[0] === target))
      ? client
      : { ...client, configPath: target, configPaths: [target] },
  );
};

export const configureClientConfiguration = async (
  client: SetupClient,
  environment: SetupProviderEnvironment = {},
  command: readonly string[] = currentClientRegistrationCommand(),
  resolveProviderRequestBudget?: ProviderRequestBudgetResolver,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
  launcherEnvironment: Readonly<NodeJS.ProcessEnv> = process.env,
  baselineRefreshed = false,
): Promise<ClientConfigurationResult> => {
  const registrationClient = await kiroRegistrationClient(client, platform);
  if (!registrationClient.ok)
    return {
      status: "failed",
      reason: "invalid_configuration",
      detail: registrationClient.error,
    };
  if (registrationClient.value !== client)
    return configureClientConfiguration(
      registrationClient.value,
      environment,
      command,
      resolveProviderRequestBudget,
      platform,
      launcherEnvironment,
    );
  if (command.length === 0)
    return {
      status: "failed",
      reason: "registration_ownership",
      detail:
        "The running REA entrypoint could not be identified; run setup from an installed REA command.",
    };
  const baselineClient = await mimoCodeBaselineWriteClient(
    client,
    environment,
    platform,
    (entry) => clientRegistrationOwnership(entry, client) === "owned",
  );
  if (!baselineClient.ok) {
    throwCleanupFailure(baselineClient.error);
    return {
      status: "failed",
      reason: "invalid_configuration",
      detail: baselineClient.error.detail,
    };
  }
  if (baselineClient.value.refusal !== undefined)
    return {
      status: "failed",
      reason: "registration_ownership",
      detail: baselineClient.value.refusal,
    };
  if (!baselineRefreshed && baselineClient.value.client !== client) {
    const baseline = await configureClientConfiguration(
      baselineClient.value.client,
      environment,
      command,
      resolveProviderRequestBudget,
      platform,
      launcherEnvironment,
      true,
    );
    if (baseline.status === "failed") return baseline;
    const refreshClient = baselineClient.value.refreshClient;
    if (refreshClient === undefined) return baseline;
    const partialWrite =
      baseline.status === "configured"
        ? {
            path: baselineClient.value.client.configPath,
            ...(baseline.backupPath === undefined
              ? {}
              : { backupPath: baseline.backupPath }),
          }
        : undefined;
    let refreshed: ClientConfigurationResult;
    try {
      refreshed = await configureClientConfiguration(
        refreshClient,
        environment,
        command,
        resolveProviderRequestBudget,
        platform,
        launcherEnvironment,
        true,
      );
    } catch (cause: unknown) {
      if (partialWrite === undefined) throw cause;
      if (cause instanceof ClientConfigurationCleanupRollbackFailure) {
        Reflect.set(cause, "partialWrite", partialWrite);
        throw cause;
      }
      if (cause instanceof RegularFileCleanupFailure)
        throw new ClientConfigurationPartialWriteFailure(cause, partialWrite);
      if (
        cause !== null &&
        (typeof cause === "object" || typeof cause === "function")
      ) {
        Reflect.set(cause, "partialWrite", partialWrite);
        throw cause;
      }
      throw Object.assign(new Error(errorMessage(cause), { cause }), {
        partialWrite,
      });
    }
    if (refreshed.status === "failed")
      return partialWrite === undefined
        ? refreshed
        : { ...refreshed, partialWrite };
    return {
      status:
        baseline.status === "configured" || refreshed.status === "configured"
          ? "configured"
          : refreshed.status,
      ...(refreshed.backupPath === undefined &&
      baseline.backupPath === undefined
        ? {}
        : { backupPath: refreshed.backupPath ?? baseline.backupPath }),
    };
  }
  if (client.configPathError !== undefined)
    return { status: "failed", reason: "path" };
  const transactionPath = await resolveClientConfigTransactionPath(
    client.configPath,
  );
  if (transactionPath === undefined)
    return { status: "failed", reason: "path" };
  return withClientConfigurationTransaction(transactionPath, () =>
    configureClientDocument(
      { client, transactionPath, platform, launcherEnvironment },
      environment,
      command,
      resolveProviderRequestBudget,
    ),
  );
};

const configurationRemediation = (error: ConfigurationError): string =>
  error.settings.length === 0
    ? error.message
    : `${error.message}: ${error.settings.map(({ setting, constraint }) => `${setting}: ${constraint}`).join("; ")}`;

const mimoCodeImportForSetup = async (
  client: SetupClient,
  sources: readonly ClientConfigurationSource[],
  platform: NodeJS.Platform,
  resources?: ArtifactResourceScope,
  explicitEnvironment: SetupProviderEnvironment = {},
): Promise<Result<MimoCodeClaudeImport | undefined, string>> => {
  if (client.format !== "mimo_code") return ok(undefined);
  const projectBlocker = await mimoCodePostProjectWriteBlocker({
    client,
    writePath: client.configPath,
    sources,
    projectDirectory: process.cwd(),
    platform,
    owned: (entry) => clientRegistrationOwnership(entry, client) === "owned",
    resources,
  });
  if (!projectBlocker.ok) {
    throwCleanupFailure(projectBlocker.error, resources);
    return err(projectBlocker.error.detail);
  }
  if (projectBlocker.value !== undefined) return err(projectBlocker.value);
  const native = mimoCodeNativeRegistration(sources);
  if (native.launcher) return ok(undefined);
  const imported = await readApplicableMimoCodeClaudeImport(
    client,
    process.cwd(),
    platform,
    resources,
    native.row,
  );
  if (!imported.ok) {
    throwCleanupFailure(imported.error, resources);
    return err(imported.error.detail);
  }
  if (
    imported.value !== undefined &&
    clientRegistrationOwnership(imported.value.entry, client) !== "owned"
  )
    return err(
      `MiMo Code imports the "${PRODUCT_IDENTITY.mcpServerKey}" registration from Claude Code settings in ${imported.value.path}, and that registration is not REA-owned, so setup did not shadow it with a native entry. Rename or remove that registration in ${imported.value.path}, then rerun setup.`,
    );
  const home = native.row
    ? ok(undefined)
    : await readShadowedMimoCodeHomeClaudeImport(
        client,
        imported.value,
        resources,
      );
  if (!home.ok) {
    throwCleanupFailure(home.error, resources);
    return err(home.error.detail);
  }
  if (
    home.value !== undefined &&
    clientRegistrationOwnership(home.value.entry, client) !== "owned"
  )
    return err(
      `MiMo Code imports the "${PRODUCT_IDENTITY.mcpServerKey}" registration from Claude Code settings in ${home.value.path}, and that registration is not REA-owned, so setup did not shadow it with a native entry. Rename or remove that registration in ${home.value.path}, then rerun setup.`,
    );
  if (
    home.value !== undefined &&
    imported.value !== undefined &&
    mimoCodeImportScopeConflict(
      home.value.entry,
      imported.value.entry,
      registrationEnvironmentProposal(explicitEnvironment).overrides,
      platform,
    )
  )
    return err(
      `MiMo Code imports the "${PRODUCT_IDENTITY.mcpServerKey}" registration from Claude Code settings in ${home.value.path} and in ${imported.value.path}, with different environment, timeout, or activation settings for each scope. One global native registration cannot preserve both, so setup did not shadow either import. Align the settings in those files, or remove one registration, then rerun setup.`,
    );
  return ok(imported.value);
};

const withMimoCodeImport = (
  client: SetupClient,
  parsed: ClientConfigurationDocument | undefined,
  imported: MimoCodeClaudeImport | undefined,
  sources: readonly ClientConfigurationSource[],
  platform: NodeJS.Platform,
): ClientConfigurationDocument | undefined => {
  if (imported === undefined) return parsed;
  const fragment = parsed?.servers[PRODUCT_IDENTITY.mcpServerKey];
  const earlier = mimoCodeEarlierUserOverrideEntry(client, sources, platform);
  const entry =
    earlier === undefined
      ? imported.entry
      : withoutMimoCodeProjectOverrides(
          imported.entry,
          earlier,
          fragment,
          platform,
        );
  if (parsed === undefined)
    return mimoCodeClaudeImportDocument({ ...imported, entry });
  const importAboveTarget =
    !(client.claudeImportPaths ?? []).includes(imported.path) &&
    !(client.openCodeUserOverridePaths ?? []).includes(client.configPath);
  return {
    ...parsed,
    servers: {
      ...parsed.servers,
      [PRODUCT_IDENTITY.mcpServerKey]: isRecord(fragment)
        ? importAboveTarget
          ? mergeMimoCodeNativeEntryLayers(fragment, entry, platform)
          : mergeMimoCodeNativeEntryLayers(entry, fragment, platform)
        : (fragment ?? entry),
    },
  };
};

const configureClientDocument = async (
  {
    client,
    transactionPath,
    platform,
    launcherEnvironment,
  }: {
    readonly client: SetupClient;
    readonly transactionPath: string;
    readonly platform: NodeJS.Platform;
    readonly launcherEnvironment: Readonly<NodeJS.ProcessEnv>;
  },
  environment: SetupProviderEnvironment,
  command: readonly string[],
  resolveProviderRequestBudget?: ProviderRequestBudgetResolver,
): Promise<ClientConfigurationResult> => {
  const format = client.format;
  if (format === undefined || format === "unsupported")
    return { status: "failed", reason: "readback" };
  const files = await readClientConfigurationFiles(
    client,
    undefined,
    platform,
    { writeOverrides: environment },
  );
  if (!files.ok) {
    throwCleanupFailure(files.error);
    return { status: "failed", reason: "readback" };
  }
  const existing = files.value.find(
    ({ sourcePath }) => sourcePath === client.configPath,
  );
  const editabilityError =
    existing?.dialect === "dsh"
      ? dshDocument(existing.document).editabilityError
      : undefined;
  if (editabilityError !== undefined)
    return { status: "failed", reason: "readback" };
  let snapshot:
    | Awaited<ReturnType<typeof readRegularFileTextSnapshot>>
    | undefined;
  try {
    snapshot = await readRegularFileTextSnapshot(transactionPath, {
      symlinks: "reject",
    });
  } catch (cause: unknown) {
    if (cause instanceof RegularFileCleanupFailure) throw cause;
    if (!isEnoentError(cause)) return { status: "failed", reason: "readback" };
  }
  const original = snapshot?.text;
  const document = parseClientConfiguration(
    original ??
      (format === "toml" ||
      format === "grok" ||
      format === "vibe" ||
      format === "dsh"
        ? ""
        : "{}"),
    format,
  );
  if (!document.ok) return { status: "failed", reason: "readback" };
  const writeDocument = clientConfigurationForWrite(
    document.value,
    files.value,
  );
  if (!writeDocument.ok)
    return {
      status: "failed",
      reason: "invalid_configuration",
      detail: configurationRemediation(writeDocument.error),
    };
  const parsed = writeDocument.value;
  const mimoImport = await mimoCodeImportForSetup(
    client,
    files.value,
    platform,
    undefined,
    environment,
  );
  if (!mimoImport.ok)
    return {
      status: "failed",
      reason: "registration_ownership",
      detail: mimoImport.error,
    };
  const inherited = withMimoCodeImport(
    client,
    parsed,
    mimoImport.value,
    files.value,
    platform,
  );
  const ownershipBlocker = registrationOwnershipBlocker(
    client,
    inherited ?? parsed,
    original ?? "",
    files.value,
    platform,
  );
  if (ownershipBlocker !== undefined)
    return {
      status: "failed",
      reason: "registration_ownership",
      detail: ownershipBlocker,
    };
  const policyEntry = await clientConfigurationDesired(
    client,
    environment,
    command,
    inherited,
    files.value,
    platform,
    launcherEnvironment,
    resolveProviderRequestBudget,
  );
  if (!policyEntry.ok) return desiredReadbackFailure(policyEntry.error);
  const policy = await readClientPolicyBlock(
    client,
    parsed,
    policyEntry.value,
    undefined,
    launcherEnvironment,
    platform,
  );
  if (!policy.ok) {
    throwCleanupFailure(policy.error);
    return { status: "failed", reason: "readback" };
  }
  if (policy.value !== undefined)
    return { status: "failed", reason: "readback" };
  const fallback = await readZcodeFallbackServers(client, platform, parsed);
  if (!fallback.ok) {
    if (fallback.error.kind !== "registration_ownership")
      throwCleanupFailure(fallback.error);
    return fallback.error.kind === "registration_ownership"
      ? {
          status: "failed",
          reason: "registration_ownership",
          detail: fallback.error.detail,
        }
      : { status: "failed", reason: "readback" };
  }
  const desiredResult = await clientConfigurationDesired(
    client,
    environment,
    command,
    {
      ...(inherited ?? parsed),
      servers: {
        ...fallback.value.servers,
        ...(inherited ?? parsed).servers,
      },
    },
    files.value,
    platform,
    launcherEnvironment,
    resolveProviderRequestBudget,
  );
  if (!desiredResult.ok) return desiredReadbackFailure(desiredResult.error);
  const desired = desiredResult.value;
  const override = inlineOverrideBlocker(
    client,
    files.value,
    desired,
    platform,
    parsed,
  );
  if (override !== undefined)
    return { status: "failed", reason: "read_only_override", detail: override };
  if (
    registrationCurrent(parsed, desired) &&
    (await privateProfileCurrent(client, original))
  )
    return { status: "unchanged" };
  return persistClientConfiguration({
    client,
    transactionPath,
    snapshot,
    format,
    original,
    parsed,
    desired,
    fallback: fallback.value,
    platform,
  });
};

const desiredReadbackFailure = (
  error: ConfigurationError,
): ClientConfigurationResult => {
  if (error.cleanupIncomplete) throw error;
  return { status: "failed", reason: "readback" };
};

interface ClientConfigurationUpdate {
  readonly client: SetupClient;
  readonly transactionPath: string;
  readonly snapshot:
    | Awaited<ReturnType<typeof readRegularFileTextSnapshot>>
    | undefined;
  readonly format: NonNullable<SetupClient["format"]>;
  readonly original: string | undefined;
  readonly parsed: ClientConfigurationDocument;
  readonly desired: unknown;
  readonly fallback: ZcodeFallback;
  readonly platform: NodeJS.Platform;
}

const persistClientConfiguration = async ({
  client,
  transactionPath,
  snapshot,
  format,
  original,
  parsed,
  desired,
  fallback,
  platform,
}: ClientConfigurationUpdate): Promise<ClientConfigurationResult> => {
  if (client.msixPackage !== undefined) {
    const target = await packageReadTargetChanged(
      client.msixPackage,
      client.configPath,
    );
    if (!target.ok)
      return {
        status: "failed",
        reason: "target_unavailable",
        failure: {
          kind: "inspect",
          path: target.error.path,
          detail: target.error.detail,
        },
      };
    if (target.value) return { status: "failed", reason: "target_changed" };
  }
  const legacyPath = legacyClientServerPath(
    parsed,
    PRODUCT_IDENTITY.mcpServerKey,
  );
  const registered = withClientServers(
    parsed,
    {
      ...fallback.servers,
      ...parsed.servers,
      [PRODUCT_IDENTITY.mcpServerKey]: desired,
    },
    platform,
    PRODUCT_IDENTITY.mcpServerKey,
  );
  const ompDisabled =
    parsed.dialect === "omp"
      ? parsed.document[OMP_DISABLED_SERVERS_KEY]
      : undefined;
  const enableOmp =
    Array.isArray(ompDisabled) &&
    ompDisabled.includes(PRODUCT_IDENTITY.mcpServerKey);
  const document =
    enableOmp && Array.isArray(ompDisabled)
      ? {
          ...registered,
          [OMP_DISABLED_SERVERS_KEY]: ompDisabled.filter(
            (name: unknown) => name !== PRODUCT_IDENTITY.mcpServerKey,
          ),
        }
      : registered;
  const serialized = serializeClientConfiguration(
    document,
    format,
    original,
    [
      clientServerPath(parsed, PRODUCT_IDENTITY.mcpServerKey),
      ...(legacyPath === undefined ? [] : [legacyPath]),
      ...(enableOmp ? [[OMP_DISABLED_SERVERS_KEY]] : []),
      ...(parsed.dialect === "grok" ? [[GROK_DISABLED_SERVERS_KEY]] : []),
      ...(parsed.dialect === "muse" ? [["schema_version"]] : []),
    ],
    {
      removeShadowedMembersAt: legacyPath === undefined ? [] : [legacyPath],
      ...(fallback.source === undefined
        ? {}
        : { zcodeFallbackSource: fallback.source }),
    },
  );
  if (!serialized.ok)
    return serialized.error.kind === "shadowed_member"
      ? {
          status: "failed",
          reason: "shadowed_member",
          path: serialized.error.path,
        }
      : {
          status: "failed",
          reason: "write",
          failure: new ClientConfigurationWriteError(
            client.configPath,
            "serialize",
            serialized.error.cause,
          ).problem,
        };
  let recoveryBackupPath: string | undefined;
  if (original !== undefined) {
    const preserved = await (
      client.privateProfile === undefined
        ? preserveCurrentRecoveryBackup
        : preservePrivateRecoveryBackup
    )(`${client.configPath}.rea.backup`, transactionPath, original);
    if (!preserved.ok) return { status: "failed", reason: "backup" };
    recoveryBackupPath = preserved.value;
  }
  let publication: ClientConfigurationPublication;
  try {
    await mkdir(dirname(client.configPath), {
      recursive: true,
      ...(client.privateProfile !== undefined
        ? { mode: PRIVATE_PROFILE_MODES.directory }
        : {}),
    });
    if (
      client.privateProfile !== undefined &&
      HOST_PLATFORM.platform !== "win32"
    )
      await securePrivateDirectory(
        dirname(transactionPath),
        client.privateProfile.home,
        () => {},
        undefined,
      );
    publication = await ClientConfigurationPublication.write(
      transactionPath,
      serialized.value,
      original,
      {
        requestedPath: client.configPath,
        state: snapshot?.state,
        ...(client.privateProfile !== undefined
          ? { requiredMode: PRIVATE_PROFILE_MODES.file }
          : {}),
      },
    );
  } catch (cause: unknown) {
    if (isClientConfigurationCleanupFailure(cause)) throw cause;
    if (cause instanceof ClientPrivateProfileError && cause.cleanupIncomplete)
      throw cause;
    if (isConfigurationConflict(cause))
      return conflictFailure(recoveryBackupPath);
    return {
      status: "failed",
      reason: "write",
      failure: (cause instanceof ClientConfigurationWriteError
        ? cause
        : new ClientConfigurationWriteError(client.configPath, "publish", cause)
      ).problem,
      ...(recoveryBackupPath === undefined
        ? {}
        : { backupPath: recoveryBackupPath }),
    };
  }
  return publication.verify(async () => {
    try {
      const text = await readRegularFileText(publication.path);
      await publication.assertCurrent(text);
      const readback = parseClientConfiguration(text, format);
      if (
        !readback.ok ||
        !registrationCurrent(readback.value, desired) ||
        Object.entries(fallback.servers).some(
          ([name, entry]) =>
            name !== PRODUCT_IDENTITY.mcpServerKey &&
            !clientConfigurationValuesEqual(
              readback.value.servers[name],
              entry,
            ),
        )
      ) {
        return await rollbackOrReadbackFailure(
          publication,
          original,
          recoveryBackupPath,
        );
      }
    } catch (cause: unknown) {
      if (isConfigurationConflict(cause) || isEnoentError(cause))
        return conflictFailure(recoveryBackupPath);
      if (cause instanceof RegularFileCleanupFailure) {
        const rollback = await restoreConfig(publication, original);
        if (!rollback.ok)
          throw new ClientConfigurationCleanupRollbackFailure(
            cause,
            rollbackFailure(rollback.error, recoveryBackupPath),
          );
        throw cause;
      }
      void cause;
      return rollbackOrReadbackFailure(
        publication,
        original,
        recoveryBackupPath,
      );
    }
    return {
      status: "configured",
      ...(recoveryBackupPath === undefined
        ? {}
        : { backupPath: recoveryBackupPath }),
    };
  });
};

interface ClientRefresh {
  readonly original: string | undefined;
  readonly parsed: ClientConfigurationDocument | undefined;
  readonly desired: unknown;
  readonly sources: readonly ClientConfigurationSource[];
  readonly overrideOrigin?: ClientInlineConfiguration["origin"];
  readonly refreshClient?: SetupClient;
  readonly refusal: string | undefined;
}

const readClientRefresh = async (
  selectedClient: SetupClient,
  providerEnvironment: SetupProviderEnvironment,
  command: readonly string[],
  {
    platform,
    resolveProviderRequestBudget,
    resources,
    currentCommandPath,
    launcherEnvironment,
    resolveBaseline = true,
  }: {
    readonly platform: NodeJS.Platform;
    readonly resolveProviderRequestBudget?: ProviderRequestBudgetResolver;
    readonly resources?: ArtifactResourceScope;
    readonly launcherEnvironment: Readonly<NodeJS.ProcessEnv>;
    readonly currentCommandPath?: string;
    readonly resolveBaseline?: boolean;
  },
): Promise<Result<ClientRefresh, ClientConfigurationFileError>> => {
  const baselineClient = resolveBaseline
    ? await mimoCodeBaselineWriteClient(
        selectedClient,
        providerEnvironment,
        platform,
        (entry) =>
          clientRegistrationOwnership(entry, selectedClient) === "owned",
        resources,
      )
    : ok<MimoCodeBaselineWrite>({ client: selectedClient });
  if (!baselineClient.ok) {
    throwCleanupFailure(baselineClient.error, resources);
    return baselineClient;
  }
  if (baselineClient.value.refusal !== undefined)
    return err({
      kind: "malformed",
      path: selectedClient.configPath,
      detail: baselineClient.value.refusal,
    });
  const client = baselineClient.value.client;
  const refreshClient = baselineClient.value.refreshClient;
  const files = await readClientConfigurationFiles(
    client,
    resources,
    platform,
    { writeOverrides: providerEnvironment },
  );
  if (!files.ok) {
    throwCleanupFailure(files.error);
    return files;
  }
  let original: string | undefined;
  try {
    original = await readRegularFileText(
      client.configPath,
      resources === undefined ? {} : { resources },
    );
  } catch (cause: unknown) {
    if (!isEnoentError(cause)) throw cause;
  }
  const document =
    original === undefined
      ? undefined
      : parseClientConfiguration(original, client.format);
  if (document?.ok === false)
    return err({
      kind: "malformed",
      path: client.configPath,
      detail: document.error.detail,
    });
  const writeDocument =
    document === undefined
      ? undefined
      : clientConfigurationForWrite(document.value, files.value);
  if (writeDocument?.ok === false)
    return err({
      kind: "malformed",
      path: client.configPath,
      detail: configurationRemediation(writeDocument.error),
    });
  const parsed = writeDocument?.value;
  const mimoImport = await mimoCodeImportForSetup(
    client,
    files.value,
    platform,
    resources,
    providerEnvironment,
  );
  const desiredResult = await clientConfigurationDesired(
    client,
    providerEnvironment,
    command,
    mimoImport.ok
      ? withMimoCodeImport(
          client,
          parsed,
          mimoImport.value,
          files.value,
          platform,
        )
      : parsed,
    files.value,
    platform,
    launcherEnvironment,
    resolveProviderRequestBudget,
    resources,
  );
  if (!desiredResult.ok)
    return err({
      kind: "malformed",
      path: client.configPath,
      detail: configurationRemediation(desiredResult.error),
    });
  const desired = desiredResult.value;
  const refresh = {
    original,
    parsed,
    desired,
    sources: files.value,
    ...(refreshClient === undefined ? {} : { refreshClient }),
  };
  const target =
    (mimoImport.ok ? undefined : mimoImport.error) ??
    dshEditabilityBlocker(client, files.value) ??
    writeTargetOwnershipBlocker(
      client,
      files.value,
      mimoImport.ok
        ? withMimoCodeImport(
            client,
            parsed,
            mimoImport.value,
            files.value,
            platform,
          )
        : parsed,
      original,
      platform,
      currentCommandPath,
    );
  if (target !== undefined) return ok({ ...refresh, refusal: target });
  const overrideOrigin = inlineRegistrationOverride(
    client,
    files.value,
    desired,
    platform,
    parsed,
  );
  if (overrideOrigin !== undefined)
    return ok({
      ...refresh,
      overrideOrigin,
      refusal: inlineOverrideRemediation(client, overrideOrigin),
    });
  const policy = await readClientPolicyBlock(
    client,
    parsed,
    desired,
    resources,
    launcherEnvironment,
    platform,
  );
  if (!policy.ok) {
    throwCleanupFailure(policy.error);
    return ok({ ...refresh, refusal: policy.error.detail });
  }
  return ok({ ...refresh, refusal: policy.value });
};

export const clientConfigurationAligned = async (
  client: SetupClient,
  providerEnvironment: SetupProviderEnvironment,
  command: readonly string[],
  resolveProviderRequestBudget?: ProviderRequestBudgetResolver,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
  launcherEnvironment: Readonly<NodeJS.ProcessEnv> = process.env,
): Promise<boolean> => {
  if (client.configPathError !== undefined) return false;
  try {
    const options =
      resolveProviderRequestBudget === undefined
        ? { platform, launcherEnvironment }
        : { platform, launcherEnvironment, resolveProviderRequestBudget };
    const refresh = await readClientRefresh(
      client,
      providerEnvironment,
      command,
      options,
    );
    if (!refresh.ok) return false;
    const current = async (
      target: SetupClient,
      value: ClientRefresh,
    ): Promise<boolean> =>
      value.original !== undefined &&
      value.parsed !== undefined &&
      value.refusal === undefined &&
      registrationCurrent(value.parsed, value.desired) &&
      (await privateProfileCurrent(target, value.original));
    if (!(await current(client, refresh.value))) return false;
    const refreshClient = refresh.value.refreshClient;
    if (refreshClient === undefined) return true;
    const refreshed = await readClientRefresh(
      refreshClient,
      providerEnvironment,
      command,
      { ...options, resolveBaseline: false },
    );
    return refreshed.ok && (await current(refreshClient, refreshed.value));
  } catch (cause: unknown) {
    if (cause instanceof RegularFileCleanupFailure) throw cause;
    void cause;
    return false;
  }
};

export interface ClientRefreshRefusal {
  readonly alignment: "refused" | "unknown";
  readonly remediation: string;
}

export const clientRefreshRefusal = async (
  client: SetupClient,
  providerEnvironment: SetupProviderEnvironment,
  command: readonly string[],
  {
    platform,
    currentCommandPath,
    resources,
    launcherEnvironment = process.env,
  }: {
    readonly platform: NodeJS.Platform;
    readonly launcherEnvironment?: Readonly<NodeJS.ProcessEnv>;
    readonly currentCommandPath: string;
    readonly resources?: ArtifactResourceScope;
  },
): Promise<ClientRefreshRefusal | undefined> => {
  const refused = (remediation: string): ClientRefreshRefusal => ({
    alignment: "refused",
    remediation: cautioned(client, remediation),
  });
  if (client.configPathError !== undefined)
    return refused(client.configPathError);
  try {
    const refresh = await readClientRefresh(
      client,
      providerEnvironment,
      command,
      {
        platform,
        currentCommandPath,
        launcherEnvironment,
        ...(resources === undefined ? {} : { resources }),
      },
    );
    if (!refresh.ok) return refused(refresh.error.detail);
    const discoveredResult = await discoveredInlineSettings(
      client,
      providerEnvironment,
      command,
      refresh.value,
      platform,
      launcherEnvironment,
      resources,
    );
    if (!discoveredResult.ok)
      return refused(configurationRemediation(discoveredResult.error));
    const discovered = discoveredResult.value;
    if (discovered !== undefined)
      return {
        alignment: "unknown",
        remediation: `${discovered.origin} sets ${discovered.settings.join(", ")} in REA's ${PRODUCT_IDENTITY.mcpServerKey} registration for ${client.configPath}; setup discovers ${discovered.settings.length === 1 ? "that setting" : "those settings"} from the installed providers and update does not, so REA cannot tell whether this registration is current. Run ${PRODUCT_IDENTITY.cliBinary} setup to check and refresh it.`,
      };
    if (refresh.value.refusal !== undefined)
      return refused(refresh.value.refusal);
    const refreshClient = refresh.value.refreshClient;
    if (refreshClient === undefined) return undefined;
    const refreshed = await readClientRefresh(
      refreshClient,
      providerEnvironment,
      command,
      {
        platform,
        currentCommandPath,
        launcherEnvironment,
        resolveBaseline: false,
        ...(resources === undefined ? {} : { resources }),
      },
    );
    if (!refreshed.ok) return refused(refreshed.error.detail);
    return refreshed.value.refusal === undefined
      ? undefined
      : refused(refreshed.value.refusal);
  } catch (cause: unknown) {
    if (cause instanceof RegularFileCleanupFailure) throw cause;
    return refused(
      `The configuration could not be read. Check its permissions before rerunning setup. ${errorMessage(cause)}`,
    );
  }
};

const discoveredInlineSettings = async (
  client: SetupClient,
  providerEnvironment: SetupProviderEnvironment,
  command: readonly string[],
  refresh: ClientRefresh,
  platform: NodeJS.Platform,
  launcherEnvironment: Readonly<NodeJS.ProcessEnv>,
  resources?: ArtifactResourceScope,
): Promise<
  Result<
    | {
        readonly origin: ClientInlineConfiguration["origin"];
        readonly settings: readonly string[];
      }
    | undefined,
    ConfigurationError
  >
> => {
  const [origin] = inlineRegistrationOrigins(client);
  if (origin === undefined) return ok(undefined);
  if (refresh.refusal !== undefined && refresh.overrideOrigin === undefined)
    return ok(undefined);
  const declared = snapshotEnvironment(
    inlineRegistrationEnvironment(refresh.sources, platform),
    platform,
  );
  const selected = snapshotEnvironment(providerEnvironment, platform);
  const adopted = Object.fromEntries(
    DISCOVERED_REGISTRATION_SETTINGS.flatMap((setting) => {
      const value = declared[setting];
      return Object.hasOwn(selected, setting) || value === undefined
        ? []
        : [[setting, value]];
    }),
  );
  const settings = Object.keys(adopted);
  if (settings.length === 0) return ok(undefined);
  if (refresh.overrideOrigin === undefined) return ok({ origin, settings });
  const desired = await clientConfigurationDesired(
    client,
    { ...providerEnvironment, ...adopted },
    command,
    refresh.parsed,
    refresh.sources,
    platform,
    launcherEnvironment,
    undefined,
    resources,
  );
  if (!desired.ok) return desired;
  return ok(
    inlineRegistrationOverride(
      client,
      refresh.sources,
      desired.value,
      platform,
      refresh.parsed,
    ) === undefined
      ? { origin, settings }
      : undefined,
  );
};

export const inspectClientConfiguration = async (
  client: SetupClient,
  providerEnvironment: SetupProviderEnvironment,
  command: readonly string[],
  resolveProviderRequestBudget?: ProviderRequestBudgetResolver,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
  launcherEnvironment: Readonly<NodeJS.ProcessEnv> = process.env,
): Promise<ClientConfigurationInspection> => {
  const registrationClient = await kiroRegistrationClient(client, platform);
  if (!registrationClient.ok)
    return { status: "invalid", remediation: registrationClient.error };
  const baselineClient = await mimoCodeBaselineWriteClient(
    registrationClient.value,
    providerEnvironment,
    platform,
    (entry) =>
      clientRegistrationOwnership(entry, registrationClient.value) === "owned",
  );
  if (!baselineClient.ok) {
    throwCleanupFailure(baselineClient.error);
    return { status: "invalid", remediation: baselineClient.error.detail };
  }
  if (baselineClient.value.refusal !== undefined)
    return { status: "invalid", remediation: baselineClient.value.refusal };
  const resolvedClient = baselineClient.value.client;
  const refreshClient = baselineClient.value.refreshClient;
  const inspection = await inspectClientDocument(
    resolvedClient,
    providerEnvironment,
    command,
    platform,
    launcherEnvironment,
    resolveProviderRequestBudget,
  );
  if (inspection.status === "invalid")
    return {
      ...inspection,
      remediation: cautioned(resolvedClient, inspection.remediation),
    };
  let combined: ClientConfigurationInspection = inspection;
  if (refreshClient !== undefined) {
    const refreshed = await inspectClientDocument(
      refreshClient,
      providerEnvironment,
      command,
      platform,
      launcherEnvironment,
      resolveProviderRequestBudget,
    );
    if (refreshed.status === "invalid")
      return {
        ...refreshed,
        remediation: cautioned(refreshClient, refreshed.remediation),
      };
    const status =
      inspection.status === "update" || refreshed.status === "update"
        ? "update"
        : inspection.status === "create" || refreshed.status === "create"
          ? "create"
          : "already_current";
    const backupPath =
      refreshed.status === "already_current" ? undefined : refreshed.backupPath;
    const targets: readonly SetupActionTarget[] = [
      ...(inspection.status === "already_current"
        ? []
        : [
            {
              path: resolvedClient.configPath,
              operation: inspection.status,
              ...(inspection.backupPath === undefined
                ? {}
                : { backupPath: inspection.backupPath }),
            },
          ]),
      ...(refreshed.status === "already_current"
        ? []
        : [
            {
              path: refreshClient.configPath,
              operation: refreshed.status,
              ...(refreshed.backupPath === undefined
                ? {}
                : { backupPath: refreshed.backupPath }),
            },
          ]),
    ];
    combined =
      status === "already_current"
        ? { status, targets }
        : {
            status,
            ...(backupPath === undefined ? {} : { backupPath }),
            targets,
          };
  }
  const withTarget: ClientConfigurationInspection =
    refreshClient !== undefined
      ? {
          ...combined,
          targetClient: refreshClient,
          additionalTargetPath: resolvedClient.configPath,
        }
      : resolvedClient === client
        ? combined
        : { ...combined, targetClient: resolvedClient };
  if (combined.status !== "create" && combined.status !== "update")
    return withTarget;
  const blocker = registrationWriteBlocker(resolvedClient, "setup");
  return blocker === undefined
    ? withTarget
    : { status: "invalid", remediation: blocker };
};

const cautioned = (client: SetupClient, refusal: string): string => {
  const caution = inlineCaution(client);
  return refusal.includes(caution) ? refusal : `${refusal}${caution}`;
};

const inspectClientDocument = async (
  client: SetupClient,
  providerEnvironment: SetupProviderEnvironment,
  command: readonly string[],
  platform: NodeJS.Platform,
  launcherEnvironment: Readonly<NodeJS.ProcessEnv>,
  resolveProviderRequestBudget?: ProviderRequestBudgetResolver,
): Promise<ClientConfigurationInspection> => {
  if (client.configPathError !== undefined)
    return { status: "invalid", remediation: client.configPathError };
  if (client.format === "unsupported") return { status: "already_current" };
  const files = await readClientConfigurationFiles(
    client,
    undefined,
    platform,
    { writeOverrides: providerEnvironment },
  );
  if (!files.ok) {
    throwCleanupFailure(files.error);
    return {
      status: "invalid",
      remediation: files.error.detail,
    };
  }
  const editabilityError = dshEditabilityBlocker(client, files.value);
  if (editabilityError !== undefined)
    return { status: "invalid", remediation: editabilityError };
  const transactionPath = await resolveClientConfigTransactionPath(
    client.configPath,
  );
  if (transactionPath === undefined)
    return {
      status: "invalid",
      remediation:
        "The configuration path is unsafe or unresolved. Check ownership and symbolic links before rerunning setup.",
    };
  const inspectRegistration = async (
    parsed?: ClientConfigurationDocument,
    original?: string,
  ): Promise<Result<unknown, string>> => {
    const mimoImport = await mimoCodeImportForSetup(
      client,
      files.value,
      platform,
      undefined,
      providerEnvironment,
    );
    if (!mimoImport.ok) return err(mimoImport.error);
    const ownershipBlocker = writeTargetOwnershipBlocker(
      client,
      files.value,
      withMimoCodeImport(
        client,
        parsed,
        mimoImport.value,
        files.value,
        platform,
      ),
      original,
      platform,
    );
    if (ownershipBlocker !== undefined) return err(ownershipBlocker);
    const desired = await clientConfigurationDesired(
      client,
      providerEnvironment,
      command,
      withMimoCodeImport(
        client,
        parsed,
        mimoImport.value,
        files.value,
        platform,
      ),
      files.value,
      platform,
      launcherEnvironment,
      resolveProviderRequestBudget,
    );
    if (!desired.ok) return err(configurationRemediation(desired.error));
    const override = inlineOverrideBlocker(
      client,
      files.value,
      desired.value,
      platform,
      parsed,
    );
    if (override !== undefined) return err(override);
    const policy = await readClientPolicyBlock(
      client,
      parsed,
      desired.value,
      undefined,
      launcherEnvironment,
      platform,
    );
    if (!policy.ok) {
      throwCleanupFailure(policy.error);
      return err(policy.error.detail);
    }
    return policy.value === undefined ? desired : err(policy.value);
  };
  let original: string;
  try {
    original = await readRegularFileText(transactionPath);
  } catch (cause: unknown) {
    if (cause instanceof RegularFileCleanupFailure) throw cause;
    if (isEnoentError(cause)) {
      const preflight = await inspectRegistration();
      if (!preflight.ok)
        return { status: "invalid", remediation: preflight.error };
      const fallback = await readZcodeFallbackServers(client, platform);
      if (!fallback.ok) {
        if (fallback.error.kind !== "registration_ownership")
          throwCleanupFailure(fallback.error);
        return { status: "invalid", remediation: fallback.error.detail };
      }
      return { status: "create" };
    }
    return {
      status: "invalid",
      remediation: `The configuration file could not be read. Check its permissions before rerunning setup. ${errorMessage(cause)}`,
    };
  }
  try {
    const document = parseClientConfiguration(original, client.format);
    if (!document.ok)
      return {
        status: "invalid",
        remediation:
          document.error.kind === "document"
            ? configurationRemediation(document.error.cause)
            : "The existing configuration is malformed. Repair it before setup applies any other changes.",
      };
    const writeDocument = clientConfigurationForWrite(
      document.value,
      files.value,
    );
    if (!writeDocument.ok)
      return {
        status: "invalid",
        remediation: configurationRemediation(writeDocument.error),
      };
    const parsed = writeDocument.value;
    const desired = await inspectRegistration(parsed, original);
    if (!desired.ok) return { status: "invalid", remediation: desired.error };
    if (
      registrationCurrent(parsed, desired.value) &&
      (await privateProfileCurrent(client, original))
    )
      return { status: "already_current" };
    const fallback = await readZcodeFallbackServers(client, platform, parsed);
    if (!fallback.ok) {
      if (fallback.error.kind !== "registration_ownership")
        throwCleanupFailure(fallback.error);
      return { status: "invalid", remediation: fallback.error.detail };
    }
  } catch (cause: unknown) {
    if (cause instanceof RegularFileCleanupFailure) throw cause;
    void cause;
    return {
      status: "invalid",
      remediation:
        "The existing configuration is malformed. Repair it before setup applies any other changes.",
    };
  }
  const backupSelection = await selectCurrentRecoveryBackup(
    `${client.configPath}.rea.backup`,
    original,
  );
  if (!backupSelection.ok)
    return {
      status: "invalid",
      remediation: backupSelection.error.detail,
    };
  return {
    status: "update",
    backupPath: backupSelection.value.backupPath,
  };
};

const inlineOverrideBlocker = (
  client: SetupClient,
  sources: readonly ClientConfigurationSource[],
  desired: unknown,
  platform: NodeJS.Platform,
  target?: ClientConfigurationDocument,
): string | undefined => {
  const origin = inlineRegistrationOverride(
    client,
    sources,
    desired,
    platform,
    target,
  );
  return origin === undefined
    ? undefined
    : inlineOverrideRemediation(client, origin);
};

const inlineOverrideRemediation = (
  client: SetupClient,
  origin: ClientInlineConfiguration["origin"],
): string =>
  `${origin} overrides REA's ${PRODUCT_IDENTITY.mcpServerKey} registration in ${client.configPath}, and REA does not edit it. Remove the ${PRODUCT_IDENTITY.mcpServerKey} server from ${origin} or make it match, then rerun setup.`;

const dshEditabilityBlocker = (
  client: SetupClient,
  sources: readonly ClientConfigurationSource[],
): string | undefined => {
  const existing = sources.find(
    ({ sourcePath }) => sourcePath === client.configPath,
  );
  return existing?.dialect === "dsh"
    ? dshDocument(existing.document).editabilityError?.message
    : undefined;
};

const writeTargetOwnershipBlocker = (
  client: SetupClient,
  sources: readonly ClientConfigurationSource[],
  parsed: ClientConfigurationDocument | undefined,
  original: string | undefined,
  platform: NodeJS.Platform,
  currentCommandPath?: string,
): string | undefined => {
  if (parsed !== undefined)
    return registrationOwnershipBlocker(
      client,
      parsed,
      original ?? "",
      sources,
      platform,
      currentCommandPath,
    );
  const inherited = effectiveClientConfiguration(
    sources,
    { client, document: undefined },
    platform,
  );
  return inherited === undefined
    ? undefined
    : registrationOwnershipBlocker(
        client,
        inherited,
        "",
        sources,
        platform,
        currentCommandPath,
      );
};

const registrationOwnershipBlocker = (
  client: SetupClient,
  parsed: ClientConfigurationDocument,
  original: string,
  sources: readonly ClientConfigurationSource[],
  platform: NodeJS.Platform,
  currentCommandPath?: string,
): string | undefined => {
  if (parsed.dialect === "dsh") return undefined;
  const name = PRODUCT_IDENTITY.mcpServerKey;
  const entries: { value: unknown; paths: readonly string[] }[] = [];
  const effective = effectiveClientConfiguration(
    sources,
    { client, document: parsed },
    platform,
  );
  if (effective !== undefined && Object.hasOwn(effective.servers, name))
    entries.push({
      value: effective.servers[name],
      paths: [
        ...(client.configPaths ?? [client.configPath]),
        ...inlineRegistrationOrigins(client),
      ],
    });
  const fragment = parsed.servers[name];
  const inheritsLauncher =
    effective !== undefined &&
    effective !== parsed &&
    isRecord(fragment) &&
    !Object.hasOwn(fragment, "command");
  if (Object.hasOwn(parsed.servers, name) && !inheritsLauncher)
    entries.push({ value: parsed.servers[name], paths: [client.configPath] });
  if (parsed.dialect === "vibe")
    entries.push(
      ...shadowedClientServers(original, parsed, name).servers.map((value) => ({
        value,
        paths: [client.configPath],
      })),
    );
  const legacy = legacyClientServer(parsed, name);
  if (legacy !== undefined) {
    entries.push({
      value: legacy.value,
      paths: [client.configPath],
    });
    entries.push(
      ...shadowedClientServers(original, parsed, name).legacyServers.map(
        (value) => ({ value, paths: [client.configPath] }),
      ),
    );
  }
  for (const entry of entries) {
    const ownership = clientRegistrationOwnership(
      entry.value,
      client,
      currentCommandPath,
    );
    if (ownership !== "owned")
      return clientRegistrationOwnershipRemediation(ownership, entry.paths);
  }
  return undefined;
};

interface ZcodeFallback {
  readonly servers: Readonly<Record<string, unknown>>;
  readonly source?: string;
}

const readZcodeFallbackServers = async (
  client: SetupClient,
  platform: NodeJS.Platform,
  parsed?: ClientConfigurationDocument,
): Promise<
  Result<
    ZcodeFallback,
    | ClientConfigurationFileError
    | {
        readonly kind: "registration_ownership";
        readonly path: string;
        readonly detail: string;
      }
  >
> => {
  if (
    client.format !== "zcode" ||
    (parsed !== undefined && Object.keys(parsed.servers).length > 0)
  )
    return ok({ servers: {} });
  const path = client.zcodeFallbackPath;
  const detail = `The ZCode fallback configuration ${path ?? "path"} is unresolved, malformed or unreadable. Repair it before rerunning setup: the first native server would suppress that fallback.`;
  if (path === undefined)
    return err({ kind: "unreadable", path: client.configPath, detail });
  const transactionPath = await resolveClientConfigTransactionPath(path);
  if (transactionPath === undefined)
    return err({ kind: "unreadable", path, detail });
  const source = await readConfigurationText(transactionPath);
  if (!source.ok)
    return err({ ...source.error, detail: `${detail} ${source.error.detail}` });
  if (source.value === undefined) return ok({ servers: {} });
  const document = parseClientConfiguration(source.value, "zcode_fallback");
  if (!document.ok)
    return err({
      kind: "malformed",
      path,
      detail: `${detail} ${document.error.detail}`,
    });
  const fallback = document.value;
  try {
    const ownershipBlocker = registrationOwnershipBlocker(
      { ...client, configPath: path, format: "zcode_fallback" },
      fallback,
      source.value,
      [],
      platform,
    );
    if (ownershipBlocker !== undefined)
      return err({
        kind: "registration_ownership",
        path,
        detail: ownershipBlocker,
      });
    const environment = clientRegistrationEnvironment(
      fallback,
      client,
      platform,
    );
    if (!environment.ok)
      return err({
        kind: "malformed",
        path,
        detail: `${detail} ${environment.error.settings.map(({ setting, constraint }) => `${setting}: ${constraint}`).join("; ")}`,
      });
    return ok({
      servers: fallback.servers,
      ...(Object.keys(fallback.servers).length === 0
        ? {}
        : { source: source.value }),
    });
  } catch (cause: unknown) {
    return err({
      kind: "malformed",
      path,
      detail: `${detail} ${errorMessage(cause)}`,
    });
  }
};

type ConfigurationRestoreFailure =
  | { readonly kind: "conflict" }
  | {
      readonly kind: "restore";
      readonly path: string;
      readonly detail: string;
    };

const restoreConfig = async (
  publication: ClientConfigurationPublication,
  original: string | undefined,
): Promise<Result<void, ConfigurationRestoreFailure>> => {
  try {
    await publication.restore(original);
    return ok(undefined);
  } catch (cause: unknown) {
    if (isConfigurationConflict(cause) || isEnoentError(cause))
      return err({ kind: "conflict" });
    return err({
      kind: "restore",
      path: publication.path,
      detail: errorMessage(cause),
    });
  }
};

const rollbackOrReadbackFailure = async (
  publication: ClientConfigurationPublication,
  original: string | undefined,
  backupPath: string | undefined,
): Promise<ClientConfigurationResult> => {
  const rollback = await restoreConfig(publication, original);
  return rollback.ok
    ? {
        status: "failed",
        reason: "readback",
        ...(backupPath === undefined ? {} : { backupPath }),
      }
    : rollbackFailure(rollback.error, backupPath);
};

const rollbackFailure = (
  failure: ConfigurationRestoreFailure,
  backupPath?: string,
): Extract<ClientConfigurationResult, { readonly status: "failed" }> =>
  failure.kind === "conflict"
    ? conflictFailure(backupPath)
    : {
        status: "failed",
        reason: "rollback",
        failure,
        ...(backupPath === undefined ? {} : { backupPath }),
      };

const isConfigurationConflict = (cause: unknown): boolean =>
  cause instanceof RegularFileChangedError ||
  cause instanceof InvalidUtf8FileError;

const conflictFailure = (
  backupPath?: string,
): Extract<ClientConfigurationResult, { readonly status: "failed" }> => ({
  status: "failed",
  reason: "conflict",
  ...(backupPath === undefined ? {} : { backupPath }),
});

const registrationCurrent = (
  parsed: ClientConfigurationDocument,
  desired: unknown,
): boolean =>
  parsed.requiresRewrite !== true &&
  (parsed.dialect !== "muse" ||
    typeof parsed.document.schema_version === "number") &&
  (parsed.dialect !== "dsh" || dshDocument(parsed.document).ready) &&
  (parsed.dialect !== "vibe" ||
    (parsed.duplicateServers?.[PRODUCT_IDENTITY.mcpServerKey]?.length ?? 0) ===
      0) &&
  clientConfigurationValuesEqual(
    parsed.servers[PRODUCT_IDENTITY.mcpServerKey],
    desired,
  ) &&
  legacyClientServerPath(parsed, PRODUCT_IDENTITY.mcpServerKey) === undefined &&
  !clientServerListedDisabled(parsed, PRODUCT_IDENTITY.mcpServerKey);

const privateProfileCurrent = async (
  client: SetupClient,
  original: string | undefined,
): Promise<boolean> =>
  client.privateProfile === undefined ||
  (original !== undefined &&
    (await privateProfileModesCurrent(
      client.configPath,
      HOST_PLATFORM.platform,
    )));

const clientConfigurationDesired = async (
  client: SetupClient,
  providerEnvironment: SetupProviderEnvironment,
  command: readonly string[],
  parsed: ClientConfigurationDocument | undefined,
  sources: readonly ClientConfigurationSource[],
  platform: NodeJS.Platform,
  launcherEnvironment: Readonly<NodeJS.ProcessEnv>,
  resolveProviderRequestBudget?: ProviderRequestBudgetResolver,
  resources?: ArtifactResourceScope,
): Promise<Result<unknown, ConfigurationError>> => {
  const effective = effectiveClientConfiguration(
    sources,
    { client, document: parsed },
    platform,
  );
  const format = clientWriteDialect(
    parsed?.dialect ?? client.format ?? "json",
    sources,
  );
  const launcher =
    command.length === 0 ? [PRODUCT_IDENTITY.cliBinary, "mcp"] : command;
  if (format === "dsh") {
    const validated = await clientRegistrationEnvironmentDetailsWithBudget(
      effective,
      client,
      providerEnvironment,
      "effective",
      resolveProviderRequestBudget,
      platform,
    );
    if (!validated.ok) return validated;
    const desired = (
      parsed === undefined
        ? new DshCordisDocument("")
        : dshDocument(parsed.document)
    ).desired(launcher, providerEnvironment, platform, {
      declared: clientDeadlines(client),
      inputs: validated.value.timeoutInputs,
    });
    if (!desired.ok) return desired;
    if (client.dshToolLoading !== undefined)
      desired.value.toolLoading = client.dshToolLoading;
    if (
      desired.value.toolLoading === "on-demand" &&
      validated.value.runtimeEnvironment.REA_MCP_TOOL_CATALOG_PROFILE ===
        "hot-cold"
    )
      return err(
        new ConfigurationError(
          "DSH on-demand loading requires --tool-catalog-profile full. To use hot-cold, select --dsh-tool-loading eager.",
        ),
      );
    return desired;
  }
  const validated = await clientRegistrationEnvironmentDetailsWithBudget(
    effective,
    client,
    providerEnvironment,
    "effective",
    clientDeadlines(client).length > 0
      ? resolveProviderRequestBudget
      : undefined,
    platform,
  );
  if (!validated.ok) return validated;
  const writeEnvironment =
    validated.value.configHomeFallbackApplied === true
      ? providerEnvironment
      : registrationEnvironmentProposal(providerEnvironment).overrides;
  const environment = clientRegistrationEnvironment(
    parsed,
    client,
    platform,
    writeEnvironment,
    "fragment",
  );
  if (!environment.ok) return environment;
  const registration = refreshClientRegistration(
    client,
    format,
    launcher,
    environment.value,
    parsed === undefined
      ? undefined
      : effectiveClientServer(parsed, PRODUCT_IDENTITY.mcpServerKey),
    validated.value.timeoutInputs,
    launcherEnvironment,
    platform,
  );
  if (!registration.ok) return registration;
  if (
    client.format === "mimo_code" &&
    (client.openCodeUserOverridePaths ?? []).includes(client.configPath)
  ) {
    const project = await readMimoCodeProjectRegistration(
      client,
      process.cwd(),
      platform,
      resources,
    );
    if (!project.ok) {
      throwCleanupFailure(project.error, resources);
      return err(new ConfigurationError(project.error.detail));
    }
    if (project.value !== undefined) {
      const target = sources.find(
        ({ sourcePath }) => sourcePath === client.configPath,
      );
      return ok(
        withoutMimoCodeProjectOverrides(
          registration.value,
          project.value.entry,
          target === undefined
            ? undefined
            : effectiveClientServer(target, PRODUCT_IDENTITY.mcpServerKey),
          platform,
        ),
      );
    }
  }
  return withInheritedGooseSettings(
    registration.value,
    format,
    client,
    parsed,
    sources,
    effective,
    writeEnvironment,
    validated.value.timeoutInputs,
    platform,
  );
};

const GOOSE_INHERITABLE_SETTINGS: readonly string[] = [
  "name",
  "description",
  "enabled",
  "timeout",
];

const withInheritedGooseSettings = (
  withoutInherited: Record<string, unknown>,
  format: ClientRegistrationDialect,
  client: SetupClient,
  parsed: ClientConfigurationDocument | undefined,
  sources: readonly ClientConfigurationSource[],
  effective: ClientConfigurationDocument | undefined,
  providerEnvironment: SetupProviderEnvironment,
  timeoutInputs: McpToolTimeoutInputs,
  platform: NodeJS.Platform,
): Result<Record<string, unknown>, ConfigurationError> => {
  if (format !== "goose") return ok(withoutInherited);
  const effectiveEntry =
    effective === undefined
      ? undefined
      : effectiveClientServer(effective, PRODUCT_IDENTITY.mcpServerKey);
  const raised = new Set(
    planClientDeadlines(
      clientDeadlines(client),
      isRecord(effectiveEntry) ? effectiveEntry : {},
      timeoutInputs,
    ).flatMap(({ write }) => (write === undefined ? [] : [write.setting.key])),
  );
  const lower = effectiveClientConfiguration(
    sources,
    { client, document: undefined },
    platform,
  );
  const declares = (
    document: ClientConfigurationDocument | undefined,
    keys: readonly string[],
  ) => {
    const entry =
      document === undefined
        ? undefined
        : effectiveClientServer(document, PRODUCT_IDENTITY.mcpServerKey);
    return (
      typeof entry === "object" &&
      entry !== null &&
      keys.some((key) => Object.hasOwn(entry, key))
    );
  };
  const spelled = (
    registration: Record<string, unknown>,
  ): Record<string, unknown> => {
    if (!declares(lower, ["env"]) || !Object.hasOwn(registration, "envs"))
      return registration;
    const { envs, ...rest } = registration;
    return { ...rest, env: envs };
  };
  const userDeclares = (keys: readonly string[]) => declares(parsed, keys);
  const registration = Object.fromEntries(
    Object.entries(withoutInherited).filter(
      ([key]) =>
        !GOOSE_INHERITABLE_SETTINGS.includes(key) ||
        userDeclares([key]) ||
        !declares(lower, [key]) ||
        raised.has(key),
    ),
  );
  const environmentKeys = ["envs", "env"];
  if (userDeclares(environmentKeys) || !declares(lower, environmentKeys))
    return ok(spelled(registration));
  const { envs: _generated, ...rest } = registration;
  if (Object.keys(providerEnvironment).length === 0) return ok(rest);
  const inherited = clientRegistrationEnvironment(
    effective,
    client,
    platform,
    providerEnvironment,
    "fragment",
  );
  return inherited.ok
    ? ok(spelled({ ...rest, envs: { ...inherited.value } }))
    : inherited;
};
