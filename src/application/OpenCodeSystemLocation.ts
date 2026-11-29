import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { PRODUCT_IDENTITY } from "../identity.js";
import { err, ok, type Result } from "../domain/result.js";
import type {
  ClientConfigurationDocument,
  ClientInlineConfiguration,
} from "./ClientConfigurationDocument.js";
import { readConfigurationFile } from "./ClientConfigurationFiles.js";
import { readOpenCodeManagedPreferences } from "./OpenCodeManagedPreferences.js";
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

/** The system and managed files as one read-only layer, in load order. */
const readUpperLayers = async (
  context: ClientPathContext,
): Promise<
  Result<ClientInlineConfiguration | undefined, ClientPathFailure>
> => {
  const documents: (ClientConfigurationDocument & { readOnlyPath: string })[] =
    [];
  let declaring: string | undefined;
  let last: string | undefined;
  const add = (path: string, document: ClientConfigurationDocument) => {
    documents.push({ ...document, readOnlyPath: path });
    last = path;
    const name = PRODUCT_IDENTITY.mcpServerKey;
    if (
      Object.hasOwn(document.servers, name) ||
      Object.hasOwn(document.legacyServers, name)
    )
      declaring = path;
  };
  for (const path of openCodeSystemConfigPaths(context)) {
    const read = await readConfigurationFile(path, "opencode");
    if (!read.ok) {
      // The failure owns the open file, so the caller can retry its close.
      if (read.error.cleanupFailure !== undefined)
        throw read.error.cleanupFailure;
      return err({ path, message: read.error.detail });
    }
    if (read.value !== undefined) add(path, read.value);
  }
  const managed = await readOpenCodeManagedPreferences(context);
  if (!managed.ok) return managed;
  if (managed.value !== undefined)
    add(managed.value.path, managed.value.document);
  const origin = declaring ?? last;
  return ok(
    origin === undefined ? undefined : { origin, path: origin, documents },
  );
};

/**
 * The user files REA may write, beneath OpenCode's system files and macOS
 * managed preferences, which override them and which REA never edits.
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
  const upper = await readUpperLayers(context);
  if (!upper.ok) return upper;
  return ok({
    configPath,
    configPaths,
    readUpperLayers: () => readUpperLayers(context),
    ...(upper.value === undefined ? {} : { inlineConfiguration: upper.value }),
  });
};
