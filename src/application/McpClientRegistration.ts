import { mkdir, realpath } from "node:fs/promises";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { dirname } from "node:path";

import {
  AnalysisCleanupLeaseGroup,
  ArtifactResourceScope,
} from "../resources/index.js";
import {
  AnalysisCancelledError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { err, ok, type Result } from "../domain/result.js";
import type { ClientRegistrationCommand } from "../domain/clientRegistrationCommand.js";
import {
  sameRegularFileState,
  RegularFileChangedError,
} from "../filesystem/RegularFile.js";
import { writeClientRegistrationBackup } from "./ClientRegistrationBackup.js";
import {
  isEnoentError,
  resolveClientConfigTransactionPath,
} from "./ClientConfigPath.js";
import {
  ClientPrivateProfileError,
  privateProfilePermissions,
  PRIVATE_PROFILE_MODES,
  type PrivateProfilePermissions,
  securePrivateDirectory,
} from "./ClientPrivateProfile.js";
import {
  ClientConfigurationPublicationFailure,
  isClientConfigurationCleanupFailure,
  retryClientConfigurationCleanup,
} from "./ClientConfigurationCleanup.js";
import { clientConfigurationValuesEqual } from "./ClientConfigurationValues.js";
import {
  ClientConfigurationPathError,
  ClientConfigurationPublication,
} from "./ClientConfigurationPublication.js";
import { withClientConfigurationTransaction } from "./ClientConfigurationTransaction.js";
import { mimoCodeBaselineWriteClient } from "./ClientConfigurationFiles.js";
import { clientRegistrationOwnership } from "./ClientRegistration.js";
import {
  prepareRegistration,
  type PreparedRegistration,
  verifyEffectiveRegistration,
} from "./McpRegistrationConfiguration.js";
import type { McpRegistrationClient } from "./McpRegistrationCatalog.js";
import {
  readRegularFileText,
  readRegularFileTextSnapshot,
} from "../process/RegularFileRead.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { withinLexicalDirectory } from "../filesystem/cacheDirectory.js";
import { canonicalCallerPath } from "../filesystem/canonicalCallerPath.js";

export interface McpClientRegistrationReceipt {
  readonly status: "configured" | "unchanged";
  readonly configPath: string;
  readonly backupPath?: string;
  readonly permissions?: PrivateProfilePermissions;
}
export type McpClientRegistrationFailure =
  | ConfigurationError
  | AnalysisCancelledError;
interface OutcomeLabels {
  readonly client: McpRegistrationClient["id"];
  readonly configPath: string;
  readonly scope: McpRegistrationClient["scope"];
}
export type McpClientRegistrationOutcome = OutcomeLabels &
  (
    | {
        readonly status: "completed";
        readonly result: Result<
          McpClientRegistrationReceipt,
          McpClientRegistrationFailure
        >;
      }
    | { readonly status: "not_started" }
  );

export const mcpClientRegistrationWritten = (
  result: Result<McpClientRegistrationReceipt, McpClientRegistrationFailure>,
): boolean =>
  result.ok
    ? result.value.status === "configured"
    : result.error.diagnostics?.["configured"] === true;

export const registerMcpClients = async (
  clients: readonly McpRegistrationClient[],
  launcher: ClientRegistrationCommand,
  signal: AbortSignal | undefined,
  resources: ArtifactResourceScope,
  platform: NodeJS.Platform,
  launcherEnvironment: Readonly<NodeJS.ProcessEnv> = process.env,
): Promise<readonly McpClientRegistrationOutcome[]> => {
  const outcomes: McpClientRegistrationOutcome[] = [];
  let cancelled = false;
  for (const client of clients) {
    const labels = {
      client: client.id,
      configPath: client.configPath,
      scope: client.scope,
    };
    if (cancelled) {
      outcomes.push({ ...labels, status: "not_started" });
      continue;
    }
    const result = await registerMcpClient(
      client,
      launcher,
      signal,
      resources,
      platform,
      launcherEnvironment,
    );
    outcomes.push({
      ...labels,
      ...(result.ok ? { configPath: result.value.configPath } : {}),
      status: "completed",
      result,
    });
    cancelled =
      signal?.aborted === true ||
      (!result.ok && result.error instanceof AnalysisCancelledError);
  }
  return outcomes;
};

const projectWriteRefusal = async (
  client: McpRegistrationClient,
  path: string,
  platform: NodeJS.Platform,
): Promise<ConfigurationError | undefined> => {
  if (client.scope !== "project") return undefined;
  let directory: string;
  try {
    directory = await realpath(client.projectRoot);
  } catch (cause: unknown) {
    return new ConfigurationError(
      `The selected project directory could not be verified: ${client.projectRoot}.`,
      { cause },
    );
  }
  if (!withinLexicalDirectory(path, directory, platform))
    return new ConfigurationError(
      `Project configuration ${client.configPath} resolves outside the selected project directory. Select a project-only file.`,
    );
  for (const source of client.readOnlyConfigPaths) {
    let physical: string;
    try {
      physical = await canonicalCallerPath(source);
    } catch (cause: unknown) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOTDIR")
        continue;
      return new ConfigurationError(
        `Read-only configuration path ${source} could not be verified before writing project settings.`,
        { cause },
      );
    }
    const aliases =
      platform === "win32"
        ? path.toLowerCase() === physical.toLowerCase()
        : path === physical;
    if (aliases)
      return new ConfigurationError(
        `Project configuration ${client.configPath} aliases the user configuration or another read-only layer at ${source}. Select a project-only file.`,
      );
  }
  return undefined;
};

export const registerMcpClient = async (
  selectedClient: McpRegistrationClient,
  launcher: ClientRegistrationCommand,
  signal: AbortSignal | undefined,
  resources: ArtifactResourceScope,
  platform: NodeJS.Platform,
  launcherEnvironment: Readonly<NodeJS.ProcessEnv> = process.env,
  baselineRefreshed = false,
  plannedLauncherReplacementPath?: string,
): Promise<
  Result<McpClientRegistrationReceipt, McpClientRegistrationFailure>
> => {
  const client = selectedClient;
  if (
    !baselineRefreshed &&
    client.id === "mimo-code" &&
    client.scope === "global" &&
    client.setupClient !== undefined
  ) {
    const setupClient = client.setupClient;
    const baselineClient = await mimoCodeBaselineWriteClient(
      setupClient,
      {},
      platform,
      (entry) => clientRegistrationOwnership(entry, setupClient) === "owned",
      resources,
    );
    if (!baselineClient.ok)
      return err(
        new ConfigurationError(
          `${baselineClient.error.detail} No settings were written.`,
          { diagnostics: { settings_path: client.configPath } },
        ),
      );
    if (baselineClient.value.refusal !== undefined)
      return err(
        new ConfigurationError(
          `${baselineClient.value.refusal} No settings were written.`,
          { diagnostics: { settings_path: client.configPath } },
        ),
      );
    if (baselineClient.value.client !== client.setupClient) {
      const baseline = await registerMcpClient(
        {
          ...client,
          configPath: baselineClient.value.client.configPath,
          setupClient: baselineClient.value.client,
        },
        launcher,
        signal,
        resources,
        platform,
        launcherEnvironment,
        true,
        baselineClient.value.refreshClient?.configPath,
      );
      if (!baseline.ok) return baseline;
      if (baselineClient.value.refreshClient === undefined) return baseline;
      const refreshed = await registerMcpClient(
        client,
        launcher,
        signal,
        resources,
        platform,
        launcherEnvironment,
        true,
      );
      if (!refreshed.ok) {
        if (baseline.value.status === "configured")
          refreshed.error.retainPrimaryDiagnostics({
            configured: true,
            partial_write: {
              path: baseline.value.configPath,
              ...(baseline.value.backupPath === undefined
                ? {}
                : { backup_path: baseline.value.backupPath }),
            },
          });
        return refreshed;
      }
      return ok({
        ...refreshed.value,
        status:
          baseline.value.status === "configured" ||
          refreshed.value.status === "configured"
            ? "configured"
            : "unchanged",
        configPath: client.configPath,
        ...(refreshed.value.backupPath === undefined &&
        baseline.value.backupPath !== undefined
          ? { backupPath: baseline.value.backupPath }
          : {}),
      });
    }
  }
  const settingsPath = client.configPath;
  let backupPath: string | undefined;
  let configured = false;
  const checkCancellation = (): void => {
    if (signal?.aborted === true)
      throw cancelledBy("MCP registration", signal, {
        diagnostics: {
          client: client.id,
          settings_path: settingsPath,
          configured,
          ...(backupPath === undefined ? {} : { backup_path: backupPath }),
        },
      });
  };
  const retainFailure = (failure: McpClientRegistrationFailure) => {
    if (backupPath !== undefined)
      failure.retainPrimaryDiagnostics({ backup_path: backupPath });
    if (signal?.aborted === true)
      analysisErrorWithCancellation(
        failure,
        cancelledBy("MCP registration", signal),
      );
    return err(failure);
  };
  try {
    checkCancellation();
    if (launcher.command.length === 0)
      return retainFailure(
        new ConfigurationError("The registration needs a nonempty executable."),
      );
    const path = await resolveClientConfigTransactionPath(settingsPath);
    if (path === undefined)
      return retainFailure(
        new ConfigurationError(
          `Client settings path could not be verified: ${settingsPath}`,
        ),
      );
    return await withClientConfigurationTransaction(path, async () => {
      checkCancellation();
      const scopeFailure = await projectWriteRefusal(client, path, platform);
      if (scopeFailure !== undefined) return retainFailure(scopeFailure);
      checkCancellation();
      const preparation = await prepareRegistration(
        path,
        client,
        launcher,
        platform,
        launcherEnvironment,
        plannedLauncherReplacementPath,
      );
      if (!preparation.ok) return retainFailure(preparation.error);
      const prepared = preparation.value;
      const { snapshot, original, contents } = prepared;
      checkCancellation();
      const unchanged = await unchangedRegistration(
        prepared,
        checkCancellation,
        resources,
      );
      if (!unchanged.ok) return retainFailure(unchanged.error);
      checkCancellation();
      if (unchanged.value !== undefined) return ok(unchanged.value);
      if (original !== undefined) {
        const backup = await writeClientRegistrationBackup(path, original);
        if (!backup.ok)
          return retainFailure(
            new ConfigurationError(backup.error.detail, {
              diagnostics: {
                settings_path: settingsPath,
                backup_path: backup.error.path,
              },
            }),
          );
        backupPath = backup.value;
      }
      checkCancellation();
      await mkdir(dirname(path), {
        recursive: true,
        ...(client.privateProfile !== undefined
          ? { mode: PRIVATE_PROFILE_MODES.directory }
          : {}),
      });
      checkCancellation();
      if (
        client.privateProfile !== undefined &&
        HOST_PLATFORM.platform !== "win32"
      )
        await securePrivateDirectory(
          dirname(path),
          client.privateProfile.home,
          checkCancellation,
          resources,
        );
      checkCancellation();
      const publication = await ClientConfigurationPublication.write(
        path,
        contents,
        original,
        {
          requestedPath: settingsPath,
          state: snapshot?.state,
          ...(client.privateProfile !== undefined
            ? { requiredMode: PRIVATE_PROFILE_MODES.file }
            : {}),
        },
      );
      const verified = await verifyRegistration(
        publication,
        prepared,
        backupPath,
        resources,
      );
      if (!verified.ok) return retainFailure(verified.error);
      configured = true;
      checkCancellation();
      return ok({
        status: "configured",
        configPath: settingsPath,
        ...(backupPath === undefined ? {} : { backupPath }),
        ...(client.privateProfile !== undefined
          ? { permissions: privateProfilePermissions(HOST_PLATFORM.platform) }
          : {}),
      });
    });
  } catch (cause: unknown) {
    if (cause instanceof AnalysisCancelledError) return err(cause);
    configured ||=
      cause instanceof ClientConfigurationPublicationFailure &&
      cause.outcome.kind === "completed";
    const failure = await registrationFailure(cause, settingsPath, resources, {
      backupPath,
      configured,
    });
    return retainFailure(failure);
  }
};

const registrationFailure = async (
  cause: unknown,
  path: string,
  resources: ArtifactResourceScope,
  progress: {
    readonly backupPath: string | undefined;
    readonly configured: boolean;
  },
): Promise<ConfigurationError> => {
  const { backupPath, configured } = progress;
  if (
    cause instanceof ClientPrivateProfileError ||
    cause instanceof ClientConfigurationPathError
  )
    return cause;
  const cleanup = isClientConfigurationCleanupFailure(cause)
    ? await retryClientConfigurationCleanup(cause, resources)
    : undefined;
  const primary = cleanup?.primary ?? cause;
  const detail = errorMessage(primary);
  const error = new ConfigurationError(
    `Could not register MCP settings at ${path}: ${detail}`,
    {
      cause,
      ...(cleanup?.cleanup === undefined ? {} : { cleanup: cleanup.cleanup }),
      diagnostics: {
        settings_path: path,
        configured,
        ...(backupPath === undefined ? {} : { backup_path: backupPath }),
      },
    },
  );
  if (cleanup !== undefined)
    new AnalysisCleanupLeaseGroup(error, cleanup.cleanupLeases);
  return error;
};

const unchangedRegistration = async (
  prepared: PreparedRegistration,
  checkCancellation: () => void,
  resources: ArtifactResourceScope,
): Promise<
  Result<McpClientRegistrationReceipt | undefined, ConfigurationError>
> => {
  const { client, path, snapshot, parsed, updated } = prepared;
  if (
    parsed.requiresRewrite === true ||
    !clientConfigurationValuesEqual(parsed.document, updated) ||
    (client.privateProfile !== undefined &&
      HOST_PLATFORM.platform !== "win32" &&
      ((snapshot?.state.mode ?? 0) & 0o777) !== PRIVATE_PROFILE_MODES.file)
  )
    return ok(undefined);
  const current = await readRegularFileTextSnapshot(path, {
    symlinks: "reject",
  });
  if (
    snapshot === undefined ||
    current.text !== snapshot.text ||
    !sameRegularFileState(snapshot.state, current.state)
  )
    throw new RegularFileChangedError(path);
  checkCancellation();
  const verified = await verifyEffectiveRegistration(prepared, current.text);
  if (!verified.ok) return verified;
  const permissionsChanged =
    client.privateProfile !== undefined && HOST_PLATFORM.platform !== "win32"
      ? await securePrivateDirectory(
          dirname(path),
          client.privateProfile.home,
          checkCancellation,
          resources,
        )
      : false;
  return ok({
    status: permissionsChanged ? "configured" : "unchanged",
    configPath: client.configPath,
    ...(client.privateProfile !== undefined
      ? { permissions: privateProfilePermissions(HOST_PLATFORM.platform) }
      : {}),
  });
};

const verifyRegistration = async (
  publication: ClientConfigurationPublication,
  prepared: PreparedRegistration,
  backupPath: string | undefined,
  resources: ArtifactResourceScope,
): Promise<Result<void, ConfigurationError>> => {
  const { original, client } = prepared;
  const settingsPath = client.configPath;
  return publication.verifyResult(async () => {
    let verified: Result<void, ConfigurationError>;
    try {
      const readback = await readRegularFileText(publication.path, {
        symlinks: "reject",
      });
      await publication.assertCurrent(readback);
      verified = await verifyEffectiveRegistration(prepared, readback);
    } catch (cause: unknown) {
      if (cause instanceof RegularFileChangedError || isEnoentError(cause))
        throw cause;
      verified = err(
        await registrationFailure(cause, settingsPath, resources, {
          backupPath,
          configured: false,
        }),
      );
    }
    if (verified.ok) return verified;
    const failure = verified.error;
    if (backupPath !== undefined)
      failure.retainPrimaryDiagnostics({ backup_path: backupPath });
    try {
      await publication.restore(original);
    } catch (rollbackCause: unknown) {
      return err(
        new ConfigurationError(
          "Client settings verification failed and restoration could not be verified",
          {
            cause: rollbackCause,
            cleanupPrimary: failure,
            diagnostics: {
              settings_path: settingsPath,
              ...(backupPath === undefined ? {} : { backup_path: backupPath }),
            },
          },
        ),
      );
    }
    return verified;
  });
};
