import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArtifactResourceScope } from "../../src/resources/ArtifactResourceScope.js";
import type { ClientRegistrationCommand } from "../../src/domain/clientRegistrationCommand.js";
import {
  registerMcpClient,
  registerMcpClients,
} from "../../src/application/McpClientRegistration.js";
import {
  mcpClientRegistrationProfile,
  type McpRegistrationClient,
} from "../../src/application/McpRegistrationCatalog.js";
import { HOST_PLATFORM } from "../../src/platform/HostPlatform.js";
import { createTestTempDirectory } from "./temporaryDirectory.js";

export const globalClient = (
  configPath: string,
  format: McpRegistrationClient["format"] = "amp",
  id: McpRegistrationClient["id"] = "amp",
): Extract<McpRegistrationClient, { scope: "global" }> => ({
  id,
  displayName: id,
  registrationProfile: mcpClientRegistrationProfile(id),
  configPath,
  format,
  scope: "global",
});

/**
 * `rea mcp add` for clients resolved for the running host, as the CLI runs it.
 * Tests that resolve clients for another platform call the owner directly.
 */
export const registerMcpClientOnHost = (
  client: McpRegistrationClient,
  launcher: ClientRegistrationCommand,
  signal: AbortSignal | undefined,
  resources: ArtifactResourceScope,
) =>
  registerMcpClient(
    client,
    launcher,
    signal,
    resources,
    HOST_PLATFORM.platform,
  );

/** Register each host-resolved client in order, as `rea mcp add` does. */
export const registerMcpClientsOnHost = (
  clients: readonly McpRegistrationClient[],
  launcher: ClientRegistrationCommand,
  signal: AbortSignal | undefined,
  resources: ArtifactResourceScope,
) =>
  registerMcpClients(
    clients,
    launcher,
    signal,
    resources,
    HOST_PLATFORM.platform,
  );

/** Create a registration settings path with optional original contents. */
export const registrationSettingsFixture =
  (prefix: string) => async (original?: string) => {
    const directory = await createTestTempDirectory(prefix);
    const path = join(directory, "settings.json");
    if (original !== undefined) await writeFile(path, original);
    return { directory, path };
  };
