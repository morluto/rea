import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { PRODUCT_IDENTITY } from "../identity.js";
import { err, ok, type Result } from "../domain/result.js";
import { readConfigurationFile } from "./ClientConfigurationFiles.js";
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

/** The file a path reaches, or its spelling while nothing exists there. */
const reached = (path: string): Promise<string> =>
  realpath(path).catch(() => resolve(path));

/**
 * The user files REA may write, beneath OpenCode's system files, which
 * override them and which REA reads but never edits.
 */
export const openCodeLayeredLocation = async (
  context: ClientPathContext,
): Promise<Result<ClientLayeredLocation, ClientPathFailure>> => {
  const configPath = existingOpenCodeConfigPath(context);
  const configPaths = openCodeConfigurationPaths(context);
  const system = openCodeSystemConfigPaths(context);
  // A user path or link reaching a system file would let REA edit it.
  const protectedFiles = await Promise.all(system.map(reached));
  for (const path of [configPath, ...configPaths])
    if (protectedFiles.includes(await reached(path)))
      return err({
        path,
        message: `${path} is an OpenCode system configuration file, which REA does not edit. Select a user file that does not reach it.`,
      });
  const documents = [];
  let declaring: string | undefined;
  let last: string | undefined;
  for (const path of system) {
    const read = await readConfigurationFile(path, "opencode");
    if (!read.ok) {
      // The failure owns the open file, so the caller can retry its close.
      if (read.error.cleanupFailure !== undefined)
        throw read.error.cleanupFailure;
      return err({ path, message: read.error.detail });
    }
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
  const origin = declaring ?? last;
  return ok({
    configPath,
    configPaths,
    ...(origin === undefined
      ? {}
      : { inlineConfiguration: { origin, path: origin, documents } }),
  });
};
