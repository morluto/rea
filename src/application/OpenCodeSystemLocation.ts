import { PRODUCT_IDENTITY } from "../identity.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  mergeClientConfigurationDocuments,
  readConfigurationFile,
} from "./ClientConfigurationFiles.js";
import {
  existingOpenCodeConfigPath,
  openCodeConfigurationPaths,
  openCodeSystemConfigPaths,
} from "./SupportedClientLocations.js";
import type {
  ClientLayeredLocation,
  ClientPathContext,
  ClientPathFailure,
} from "./SupportedClients.js";

/**
 * The user files REA may write, beneath OpenCode's system files, which
 * override them and which REA reads but never edits.
 */
export const openCodeLayeredLocation = async (
  context: ClientPathContext,
): Promise<Result<ClientLayeredLocation, ClientPathFailure>> => {
  const documents = [];
  let declaring: string | undefined;
  let last: string | undefined;
  for (const path of openCodeSystemConfigPaths(context)) {
    const read = await readConfigurationFile(path, "opencode");
    if (!read.ok) return err({ path, message: read.error.detail });
    if (read.value === undefined) continue;
    documents.push(read.value);
    last = path;
    const name = PRODUCT_IDENTITY.mcpServerKey;
    if (
      Object.hasOwn(read.value.servers, name) ||
      Object.hasOwn(read.value.legacyServers, name)
    )
      declaring = path;
  }
  const parsed = mergeClientConfigurationDocuments(documents, context.platform);
  const origin = declaring ?? last;
  return ok({
    configPath: existingOpenCodeConfigPath(context),
    configPaths: openCodeConfigurationPaths(context),
    ...(parsed === undefined || origin === undefined
      ? {}
      : { inlineConfiguration: { origin, path: origin, parsed } }),
  });
};
