import { posix, win32 } from "node:path";

import { PRODUCT_IDENTITY } from "../identity.js";
import { isEnoentError } from "./ClientConfigPath.js";
import type { ClientConfigurationDocument } from "./ClientConfigurationDocument.js";
import { clientConfigurationRecordSchema } from "./ClientConfigurationValues.js";
import { err, ok, type Result } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { readRegularFileText } from "../process/RegularFileRead.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import { environmentKey } from "../process/snapshotEnvironment.js";

export interface MimoCodeClaudeImport {
  readonly path: string;
  readonly entry: Record<string, unknown>;
}

const stringRecord = (value: unknown): Record<string, string> | undefined => {
  const parsed = clientConfigurationRecordSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const entries = Object.entries(parsed.data).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

const convertClaudeEntry = (
  value: unknown,
): Record<string, unknown> | undefined => {
  const parsed = clientConfigurationRecordSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const input = parsed.data;
  if (input.type === "sse") return undefined;
  const args = input.args === undefined ? [] : input.args;
  if (!Array.isArray(args) || !args.every((item) => typeof item === "string"))
    return undefined;
  const enabled =
    input.disabled === true || input.enabled === false ? false : true;
  const environment =
    stringRecord(input.environment) ?? stringRecord(input.env);
  const timeout =
    typeof input.timeout === "number" ? { timeout: input.timeout } : {};
  const type = typeof input.type === "string" ? input.type : undefined;
  if (
    typeof input.command === "string" &&
    (type === undefined || ["local", "stdio"].includes(type))
  )
    return {
      type: "local",
      command: [input.command, ...args],
      ...(environment === undefined ? {} : { environment }),
      enabled,
      ...timeout,
    };
  if (
    typeof input.url === "string" &&
    (type === undefined || ["remote", "http"].includes(type))
  )
    return { type: "remote", url: input.url, enabled, ...timeout };
  return undefined;
};

export const mimoCodeClaudeImportPaths = (
  homePaths: readonly string[],
  projectDirectory: string,
  platform: NodeJS.Platform,
): readonly string[] => {
  const projectPath = (platform === "win32" ? win32 : posix).join(
    projectDirectory,
    ".claude.json",
  );
  return homePaths.includes(projectPath)
    ? homePaths
    : [...homePaths, projectPath];
};

export interface MimoCodeClaudeImportFailure {
  readonly path: string;
  readonly detail: string;
  readonly cleanupFailure?: RegularFileCleanupFailure;
}

export const readMimoCodeClaudeImport = async (
  paths: readonly string[],
  resources?: ArtifactResourceScope,
): Promise<
  Result<MimoCodeClaudeImport | undefined, MimoCodeClaudeImportFailure>
> => {
  let found: MimoCodeClaudeImport | undefined;
  for (const path of paths) {
    let text: string;
    try {
      text = await readRegularFileText(
        path,
        resources === undefined ? {} : { resources },
      );
    } catch (cause: unknown) {
      if (isEnoentError(cause)) continue;
      return err({
        path,
        detail: `MiMo Code imports Claude Code settings from ${path}, but that file could not be read: ${errorMessage(cause)}. Check its permissions, then rerun.`,
        ...(cause instanceof RegularFileCleanupFailure
          ? { cleanupFailure: cause }
          : {}),
      });
    }
    let document: unknown;
    try {
      document = JSON.parse(text.replace(/^\uFEFF/u, ""));
    } catch {
      return err({
        path,
        detail: `MiMo Code imports Claude Code settings from ${path}, but that file is not valid JSON, so its "${PRODUCT_IDENTITY.mcpServerKey}" registration is unknown. Repair it, then rerun.`,
      });
    }
    const root = clientConfigurationRecordSchema.safeParse(document);
    if (!root.success)
      return err({
        path,
        detail: `MiMo Code imports Claude Code settings from ${path}, but that file does not contain a settings object, so its "${PRODUCT_IDENTITY.mcpServerKey}" registration is unknown. Repair it, then rerun.`,
      });
    if (root.data.mcpServers === undefined) continue;
    const servers = clientConfigurationRecordSchema.safeParse(
      root.data.mcpServers,
    );
    if (!servers.success)
      return err({
        path,
        detail: `MiMo Code imports Claude Code settings from ${path}, but its mcpServers value is not an object, so its "${PRODUCT_IDENTITY.mcpServerKey}" registration is unknown. Repair it, then rerun.`,
      });
    if (!Object.hasOwn(servers.data, PRODUCT_IDENTITY.mcpServerKey)) continue;
    const entry = convertClaudeEntry(
      servers.data[PRODUCT_IDENTITY.mcpServerKey],
    );
    if (entry === undefined)
      return err({
        path,
        detail: `MiMo Code imports the "${PRODUCT_IDENTITY.mcpServerKey}" registration from Claude Code settings in ${path}, but REA cannot interpret that registration, so it was not treated as absent. Rename or remove that registration in ${path}, then rerun.`,
      });
    found = { path, entry };
  }
  return ok(found);
};

export const mimoCodeClaudeImportDocument = (
  imported: MimoCodeClaudeImport,
): ClientConfigurationDocument => ({
  document: { mcp: { [PRODUCT_IDENTITY.mcpServerKey]: imported.entry } },
  servers: { [PRODUCT_IDENTITY.mcpServerKey]: imported.entry },
  serversPath: ["mcp"],
  dialect: "mimo_code",
  environmentKey: "environment",
  legacyServers: {},
});

export const mimoCodeImportScopeConflict = (
  homeEntry: Record<string, unknown>,
  projectEntry: Record<string, unknown>,
  explicitEnvironment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): boolean => {
  if ((homeEntry.enabled === false) !== (projectEntry.enabled === false))
    return true;
  if (homeEntry.timeout !== projectEntry.timeout) return true;
  const homeEnvironment = stringRecord(homeEntry.environment) ?? {};
  const projectEnvironment = stringRecord(projectEntry.environment) ?? {};
  const explicit = new Set(
    Object.keys(explicitEnvironment).map((key) =>
      environmentKey(key, platform),
    ),
  );
  const byIdentity = (environment: Record<string, string>) =>
    new Map(
      Object.entries(environment).map(([key, value]) => [
        environmentKey(key, platform),
        value,
      ]),
    );
  const homeByKey = byIdentity(homeEnvironment);
  const projectByKey = byIdentity(projectEnvironment);
  return [...new Set([...homeByKey.keys(), ...projectByKey.keys()])].some(
    (identity) =>
      !explicit.has(identity) &&
      homeByKey.get(identity) !== projectByKey.get(identity),
  );
};
