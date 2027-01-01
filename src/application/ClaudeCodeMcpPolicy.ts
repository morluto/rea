import { stat } from "node:fs/promises";
import { ok, type Result } from "../domain/result.js";
import { isMissingPathError } from "../filesystem/isMissingPathError.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { isRecord } from "../kernel/isRecord.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import {
  readConfigurationFile,
  type ClientConfigurationFileError,
} from "./ClientConfigurationFiles.js";

const key = PRODUCT_IDENTITY.mcpServerKey;

export interface ClaudeCodeManagedPaths {
  readonly mcp: string;
  readonly settings: string;
}

interface Block {
  readonly path: string;
  readonly reason: string;
}

interface Allowlist {
  readonly named: boolean;
  readonly hasUrls: boolean;
  readonly commands: readonly (readonly string[])[];
}

interface LocalPolicy {
  readonly control?: Block;
  readonly settingsPath?: string;
  readonly denied: readonly (string | readonly string[])[];
  readonly allowed?: Allowlist;
}

const parseAllowlist = (value: unknown): Allowlist | undefined => {
  const entries: readonly unknown[] = Array.isArray(value) ? value : [];
  let named = false;
  let hasUrls = false;
  const commands: (readonly string[])[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || Object.keys(entry).length !== 1) return undefined;
    if (typeof entry.serverName === "string")
      named ||= entry.serverName === key;
    else if (typeof entry.serverUrl === "string") hasUrls = true;
    else if (
      Array.isArray(entry.serverCommand) &&
      entry.serverCommand.length > 0 &&
      entry.serverCommand.every(
        (arg: unknown): arg is string => typeof arg === "string",
      )
    )
      commands.push(entry.serverCommand);
    else return undefined;
  }
  return { named, hasUrls, commands };
};

const mayHaveSettingsDropIns = async (
  settingsPath: string,
): Promise<boolean> => {
  try {
    await stat(settingsPath.replace(/\.json$/u, ".d"));
    return true;
  } catch (cause: unknown) {
    return !isMissingPathError(cause);
  }
};

export const readClaudeCodeMcpPolicy = async (
  paths: ClaudeCodeManagedPaths | undefined,
  resources: ArtifactResourceScope | undefined,
): Promise<Result<LocalPolicy, ClientConfigurationFileError>> => {
  if (paths === undefined) return ok({ denied: [] });
  const exclusive = await readConfigurationFile(
    paths.mcp,
    "claude_code",
    resources,
  );
  if (!exclusive.ok) return exclusive;
  if (exclusive.value !== undefined)
    return ok({
      control: {
        path: paths.mcp,
        reason: `Claude Code manages MCP through ${paths.mcp}. Use that file to inspect the managed server set. REA leaves this file and the shadowed registration alone during setup.`,
      },
      denied: [],
    });

  const settings = await readConfigurationFile(
    paths.settings,
    "claude_code",
    resources,
  );
  if (!settings.ok) return settings;
  if (settings.value === undefined) return ok({ denied: [] });
  const {
    allowedMcpServers,
    allowManagedMcpServersOnly,
    deniedMcpServers,
    managedMcpServers,
    policyHelper,
  } = settings.value.document;
  const provided = isRecord(managedMcpServers)
    ? managedMcpServers[key]
    : undefined;
  if (
    isRecord(provided) &&
    (provided.type === "http" ||
      provided.type === "streamable-http" ||
      provided.type === "sse") &&
    typeof provided.url === "string" &&
    provided.url.length > 0
  )
    return ok({
      control: {
        path: paths.settings,
        reason: `Claude Code provides the ${key} server through managedMcpServers in ${paths.settings}. Inspect that managed entry to see what Claude Code uses.`,
      },
      denied: [],
    });

  const denied: (string | readonly string[])[] = [];
  if (Array.isArray(deniedMcpServers))
    for (const entry of deniedMcpServers as readonly unknown[]) {
      if (!isRecord(entry) || Object.keys(entry).length !== 1) continue;
      if (typeof entry.serverName === "string") denied.push(entry.serverName);
      else if (
        Array.isArray(entry.serverCommand) &&
        entry.serverCommand.length > 0 &&
        entry.serverCommand.every(
          (arg: unknown): arg is string =>
            typeof arg === "string" && !arg.includes("${"),
        )
      )
        denied.push(entry.serverCommand);
    }
  const allowed =
    allowManagedMcpServersOnly === true &&
    allowedMcpServers !== undefined &&
    allowedMcpServers !== null &&
    policyHelper === undefined &&
    !(await mayHaveSettingsDropIns(paths.settings))
      ? parseAllowlist(allowedMcpServers)
      : undefined;
  return ok({
    denied,
    settingsPath: paths.settings,
    ...(allowed === undefined ? {} : { allowed }),
  });
};

const sameCommand = (
  rule: readonly string[],
  command: readonly unknown[],
): boolean =>
  rule.length === command.length &&
  rule.every((arg, index) => arg === command[index]);

const isLiteral = (command: readonly unknown[]): boolean =>
  command.every((arg) => typeof arg === "string" && !arg.includes("${"));

const allowlistExcludes = (
  { named, hasUrls, commands }: Allowlist,
  command: readonly unknown[] | undefined,
): boolean =>
  commands.length > 0
    ? command !== undefined &&
      isLiteral(command) &&
      commands.every((rule) => isLiteral(rule) && !sameCommand(rule, command))
    : !named && (command !== undefined || !hasUrls);

export const claudeCodeMcpBlock = (
  policy: LocalPolicy,
  entry: unknown,
): Block | undefined => {
  if (policy.control !== undefined) return policy.control;
  if (policy.settingsPath === undefined) return undefined;
  const command =
    isRecord(entry) &&
    typeof entry.command === "string" &&
    (entry.args === undefined || Array.isArray(entry.args))
      ? [entry.command, ...(entry.args ?? [])]
      : undefined;
  const blocked = policy.denied.some((rule) =>
    typeof rule === "string"
      ? rule === key
      : command !== undefined && sameCommand(rule, command),
  );
  if (blocked)
    return {
      path: policy.settingsPath,
      reason: `Claude Code deniedMcpServers in ${policy.settingsPath} blocks the ${key} server. Ask the policy owner to review the matching rule.`,
    };
  const denyNeedsCommand =
    command === undefined &&
    policy.denied.some((rule) => typeof rule !== "string");
  if (
    policy.allowed !== undefined &&
    !denyNeedsCommand &&
    allowlistExcludes(policy.allowed, command)
  )
    return {
      path: policy.settingsPath,
      reason: `Claude Code allowedMcpServers in ${policy.settingsPath} does not allow the ${key} server. Ask the policy owner to add it to that list. If your organization also sends Claude Code a cloud or device policy, that policy's list can replace this one.`,
    };
  return undefined;
};
