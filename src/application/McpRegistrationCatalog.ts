import {
  AnalysisCancelledError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";

import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { err, ok, type Result } from "../domain/result.js";
import type {
  ClientConfigurationFormat,
  ClientInlineConfiguration,
} from "./ClientConfigurationDocument.js";
import {
  appDataRedirection,
  clientEvidencePaths,
  registrationWriteBlocker,
  supportedClientDefinition,
  supportedClients,
  resolveSupportedClients,
  type ClientSystemPaths,
  type SetupClient,
  type SupportedClientName,
} from "./SupportedClients.js";
import { redirectedWriteBlocker } from "../filesystem/MsixPackageStorage.js";
import type { ClientRegistrationProfile } from "./ClientRegistrationProfile.js";
import {
  isMcpRegistrationClientId,
  MCP_REGISTRATION_CLIENTS,
  resolveMcpRegistrationClientId,
  type McpRegistrationClientId,
} from "../contracts/mcpRegistration.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import {
  selectedPath,
  present,
  fixedProjectLocation,
  type McpRegistrationLocationContext,
  type McpRegistrationLocationResult,
} from "./McpRegistrationLocations.js";

interface ClientDescriptor {
  readonly displayName: string;
  readonly format: ClientConfigurationFormat;
  readonly projectLocation?: (
    context: McpRegistrationLocationContext,
  ) => Promise<McpRegistrationLocationResult>;
  readonly projectFormat?: ClientConfigurationFormat;
  readonly verifyEffectiveProject: boolean;
  readonly registrationProfile: ClientRegistrationProfile;
  readonly setupName: SupportedClientName;
}

const clientDescriptor = (id: McpRegistrationClientId): ClientDescriptor => {
  const name: SupportedClientName = MCP_REGISTRATION_CLIENTS[id];
  const row = supportedClientDefinition(name);
  if (row.format === "unsupported")
    throw new Error(`${row.name} has no registration format`);
  const projectPaths = row.mcpAdd?.projectPaths;
  const projectLocation =
    row.mcpAdd?.projectLocation ??
    (projectPaths === undefined
      ? undefined
      : fixedProjectLocation(projectPaths));
  return {
    displayName: row.displayName,
    format: row.format,
    verifyEffectiveProject: row.mcpAdd?.verifyEffectiveProject === true,
    ...(projectLocation === undefined ? {} : { projectLocation }),
    ...(row.mcpAdd?.projectFormat === undefined
      ? {}
      : { projectFormat: row.mcpAdd.projectFormat }),
    registrationProfile: row.registrationProfile,
    setupName: name,
  };
};

interface McpRegistrationClientBase {
  readonly registrationProfile: ClientRegistrationProfile;
  readonly id: McpRegistrationClientId;
  readonly displayName: string;
  readonly configPath: string;
  readonly configPaths?: readonly string[];
  readonly inlineConfiguration?: ClientInlineConfiguration;
  readonly format: ClientConfigurationFormat;
  readonly privateProfile?: SetupClient["privateProfile"];
  readonly setupClient?: SetupClient;
}

export type McpRegistrationClient = McpRegistrationClientBase &
  (
    | { readonly scope: "global" }
    | {
        readonly scope: "project";
        readonly projectRoot: string;
        readonly readOnlyConfigPaths: readonly string[];
        readonly projectConfiguration?: {
          readonly directory: string;
          readonly userClient: SetupClient;
        };
      }
  );

export interface McpRegistrationSelection {
  readonly agents: readonly string[];
  readonly global: boolean;
  readonly cwd: string;
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly systemPaths?: ClientSystemPaths;
  readonly signal?: AbortSignal;
}

type CatalogFailure = ConfigurationError | AnalysisCancelledError;
const checkCancellation = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) throw cancelledBy("MCP registration selection", signal);
};

const selectedIds = (
  agents: readonly string[],
): Result<McpRegistrationClientId[], ConfigurationError> => {
  const ids: McpRegistrationClientId[] = [];
  for (const agent of agents) {
    const id = resolveMcpRegistrationClientId(agent);
    if (id === undefined)
      return err(
        new ConfigurationError(
          `Unknown MCP client '${agent}'. Supported --agent values: ${Object.keys(MCP_REGISTRATION_CLIENTS).join(", ")}.`,
        ),
      );
    if (!ids.includes(id)) ids.push(id);
  }
  return ok(ids);
};

export const mcpClientRegistrationProfile = (
  id: McpRegistrationClientId,
): ClientRegistrationProfile => clientDescriptor(id).registrationProfile;

const projectTarget = async (
  id: McpRegistrationClientId,
  context: McpRegistrationLocationContext &
    Pick<McpRegistrationSelection, "systemPaths">,
): Promise<Result<McpRegistrationClient, CatalogFailure>> => {
  const descriptor = clientDescriptor(id);
  if (descriptor.projectLocation === undefined)
    return err(
      new ConfigurationError(
        `${descriptor.displayName} has no project-scoped registration. Remove --no-global or select a project-capable client; no settings were written.`,
      ),
    );
  const resolved = await descriptor.projectLocation(context);
  if (!resolved.ok) return resolved;
  const needsUserClient =
    resolved.value.readOnlyConfigPaths === undefined ||
    descriptor.verifyEffectiveProject;
  const userClient =
    id === "opencode"
      ? context.setup.find(({ name }) => name === descriptor.setupName)
      : needsUserClient
        ? supportedClients(
            context.home,
            context.platform,
            context.environment,
            context.systemPaths,
            descriptor.setupName,
          )[0]
        : undefined;
  if (needsUserClient && userClient === undefined)
    return err(
      new ConfigurationError(
        `${descriptor.displayName}'s user configuration could not be located for project registration.`,
      ),
    );
  if (userClient?.configPathError !== undefined)
    return err(new ConfigurationError(userClient.configPathError));
  const readOnlyConfigPaths =
    resolved.value.readOnlyConfigPaths ??
    (userClient === undefined
      ? []
      : (userClient.configPaths ?? [userClient.configPath]).map((path) =>
          selectedPath(path, context),
        ));
  return ok({
    id,
    displayName: descriptor.displayName,
    registrationProfile: mcpClientRegistrationProfile(id),
    ...resolved.value,
    scope: "project",
    readOnlyConfigPaths,
    ...(userClient === undefined || !descriptor.verifyEffectiveProject
      ? {}
      : { projectConfiguration: { directory: context.cwd, userClient } }),
    ...(id === "claude-code" && userClient !== undefined
      ? { setupClient: userClient }
      : {}),
    format: descriptor.projectFormat ?? descriptor.format,
  });
};

const globalTarget = (
  id: McpRegistrationClientId,
  context: McpRegistrationLocationContext,
): Result<
  { client: McpRegistrationClient; markers: readonly string[] },
  ConfigurationError
> => {
  const descriptor = clientDescriptor(id);
  const setupClient = context.setup.find(
    ({ name }) => name === descriptor.setupName,
  );
  if (setupClient === undefined)
    return err(
      new ConfigurationError(
        `The registration catalog has no path owner for ${descriptor.setupName}.`,
      ),
    );
  if (setupClient.configPathError !== undefined)
    return err(
      setupClient.configPathFailure ??
        new ConfigurationError(setupClient.configPathError),
    );
  return ok({
    client: {
      id,
      displayName: descriptor.displayName,
      registrationProfile: mcpClientRegistrationProfile(id),
      configPath: selectedPath(setupClient.configPath, context),
      ...(setupClient.configPaths === undefined
        ? {}
        : {
            configPaths: setupClient.configPaths.map((path) =>
              selectedPath(path, context),
            ),
          }),
      scope: "global",
      format: descriptor.format,
      ...(setupClient.inlineConfiguration === undefined
        ? {}
        : { inlineConfiguration: setupClient.inlineConfiguration }),
      ...(setupClient.privateProfile === undefined
        ? {}
        : { privateProfile: setupClient.privateProfile }),
      setupClient,
    },
    markers: clientEvidencePaths(setupClient).map((path) =>
      selectedPath(path, context),
    ),
  });
};

const msixWriteBlocker = (
  clients: readonly McpRegistrationClient[],
  context: McpRegistrationLocationContext,
): string | undefined => {
  for (const { setupClient } of clients) {
    const blocker =
      setupClient === undefined
        ? undefined
        : registrationWriteBlocker(setupClient, "mcp add");
    if (blocker !== undefined) return blocker;
  }
  return redirectedWriteBlocker(
    appDataRedirection(context.setup),
    clients.map(({ configPath }) => configPath),
    "mcp add",
  );
};

const selectRegistrationClients = async (
  selection: McpRegistrationSelection,
  resources: ArtifactResourceScope,
): Promise<Result<readonly McpRegistrationClient[], CatalogFailure>> => {
  checkCancellation(selection.signal);
  const selectedIdsResult = selectedIds(selection.agents);
  if (!selectedIdsResult.ok) return selectedIdsResult;
  const ids = selectedIdsResult.value;
  const context: McpRegistrationLocationContext = {
    ...selection,
    resources,
    setup:
      selection.global || ids.includes("opencode")
        ? await resolveSupportedClients(
            selection.home,
            selection.platform,
            selection.environment,
            selection.systemPaths,
            resources,
          )
        : [],
  };
  const clients: McpRegistrationClient[] = [];
  if (!selection.global) {
    if (ids.length === 0)
      return err(
        new ConfigurationError(
          "Default MCP registration includes global-only Amp. Select project-capable --agent values or remove --no-global; no settings were written.",
        ),
      );
    for (const id of ids) {
      checkCancellation(selection.signal);
      const target = await projectTarget(id, context);
      if (!target.ok) return target;
      clients.push(target.value);
    }
    checkCancellation(selection.signal);
    return ok(clients);
  }
  if (ids.length > 0) {
    for (const id of ids) {
      const target = globalTarget(id, context);
      if (!target.ok) return target;
      checkCancellation(selection.signal);
      clients.push(target.value.client);
    }
  } else {
    const all: McpRegistrationClient[] = [];
    for (const id of Object.keys(MCP_REGISTRATION_CLIENTS).filter(
      isMcpRegistrationClientId,
    )) {
      checkCancellation(selection.signal);
      if (id === "amp") continue;
      const target = globalTarget(id, context);
      if (!target.ok) return target;
      const { client, markers } = target.value;
      all.push(client);
      let detected = false;
      for (const marker of markers) {
        const exists = await present(marker);
        if (!exists.ok) return exists;
        detected ||= exists.value;
      }
      if (detected) clients.push(client);
    }
    const amp = globalTarget("amp", context);
    if (!amp.ok) return amp;
    checkCancellation(selection.signal);
    if (clients.length === 0) clients.push(...all);
    clients.push(amp.value.client);
  }
  const blocker = msixWriteBlocker(clients, context);
  if (blocker !== undefined)
    return err(new ConfigurationError(`${blocker} No settings were written.`));
  checkCancellation(selection.signal);
  return ok(clients);
};

export const resolveMcpRegistrationClients = async (
  selection: McpRegistrationSelection,
  resources: ArtifactResourceScope,
): Promise<Result<readonly McpRegistrationClient[], CatalogFailure>> => {
  const result = await selectRegistrationClients(selection, resources).catch(
    (cause: unknown) =>
      err(
        cause instanceof AnalysisCancelledError
          ? cause
          : new ConfigurationError(
              "Could not resolve MCP registration locations.",
              { cause },
            ),
      ),
  );
  if (!result.ok && selection.signal?.aborted === true)
    analysisErrorWithCancellation(
      result.error,
      cancelledBy("MCP registration selection", selection.signal),
    );
  return result;
};
