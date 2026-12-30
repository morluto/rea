import { readdirSync, readFileSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";

import { z } from "zod";

import { err, ok, type Result } from "../domain/result.js";
import { isMissingPathError } from "../filesystem/isMissingPathError.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { absoluteClientRoot, joinClientPath } from "./ClientConfigRoots.js";
import { windowsAppDataRoots } from "./MsixPackageStorage.js";
import type {
  ClientLocation,
  ClientPathContext,
  ClientPathFailure,
  ClientPathResult,
} from "./SupportedClients.js";

const applicationSettingsSchema = z.object({ data_folder: z.string().min(1) });
const janDataDecisionSchema = z.object({
  decision: z.enum(["fresh", "undecided", "use"]),
});
const migrationSchema = z.object({
  mode: z.string(),
  status: z.string(),
  destination: z.object({ data_folder: z.string().min(1) }),
});

const FLINT_RUN_MARKERS = [
  "flint-profile.json",
  "crashes",
  "running.flag",
  "audit",
  "trusted-folders.json",
  "provider_secrets.index.json",
] as const;

const unreadablePath = (path: string, cause: unknown): ClientPathFailure => ({
  path,
  message: `${path} could not be read, so REA cannot establish which data folder Flint uses: ${errorMessage(cause)}. Repair access to it, then rerun.`,
});

const probePath = (
  path: string,
  probe: (path: string) => unknown,
): Result<boolean, ClientPathFailure> => {
  try {
    probe(path);
    return ok(true);
  } catch (cause: unknown) {
    return isMissingPathError(cause)
      ? ok(false)
      : err(unreadablePath(path, cause));
  }
};

const folderExists = (path: string) => probePath(path, readdirSync);
const fileExists = (path: string) => probePath(path, statSync);

const readFlintJson = <Output>(
  path: string,
  schema: z.ZodType<Output>,
): Result<Output | undefined, ClientPathFailure> => {
  try {
    return ok(schema.parse(JSON.parse(readFileSync(path, "utf8"))));
  } catch (cause: unknown) {
    if (isMissingPathError(cause)) return ok(undefined);
    return err(unreadablePath(path, cause));
  }
};

const applicationDataDirectory = ({
  home,
  platform,
  env,
}: ClientPathContext): string => {
  if (platform === "win32") return windowsAppDataRoots(home, env).roaming;
  if (platform === "darwin")
    return posix.join(home, "Library", "Application Support");
  const xdg = env.XDG_DATA_HOME;
  return xdg !== undefined && posix.isAbsolute(xdg)
    ? xdg
    : posix.join(home, ".local", "share");
};

const resolveSharedJanFolder = (
  janData: string,
  flintConfig: string,
  flintData: string,
  platform: NodeJS.Platform,
): ClientPathResult => {
  const migration = readFlintJson(
    joinClientPath(flintConfig, platform, "migration_manifest.json"),
    migrationSchema,
  );
  if (!migration.ok) return migration;
  if (
    migration.value?.status === "complete" &&
    ["copy", "move"].includes(migration.value.mode)
  ) {
    const destination = migration.value.destination.data_folder;
    const migrated = folderExists(destination);
    if (!migrated.ok) return migrated;
    if (migrated.value) return ok(destination);
  }
  const choice = readFlintJson(
    joinClientPath(flintConfig, platform, "legacy_data_decision.json"),
    janDataDecisionSchema,
  );
  if (!choice.ok) return choice;
  if (choice.value !== undefined)
    return ok(choice.value.decision === "use" ? janData : flintData);
  if (migration.value !== undefined) return ok(janData);
  for (const marker of FLINT_RUN_MARKERS) {
    const found = fileExists(joinClientPath(janData, platform, marker));
    if (!found.ok) return found;
    if (found.value) return ok(janData);
  }
  return ok(flintData);
};

const flintDataFolder = (context: ClientPathContext): ClientPathResult => {
  const { env, platform } = context;
  const variable =
    env.FLINT_DATA_FOLDER === undefined
      ? "JAN_DATA_FOLDER"
      : "FLINT_DATA_FOLDER";
  const override = env[variable];
  if (override)
    return absoluteClientRoot(override, variable, "Flint", platform);

  const root = applicationDataDirectory(context);
  const flintConfig = joinClientPath(root, platform, "Flint");
  const flintData = joinClientPath(flintConfig, platform, "data");
  const settingsPath = joinClientPath(root, platform, "Jan", "settings.json");
  const settings = readFlintJson(settingsPath, applicationSettingsSchema);
  if (!settings.ok) return settings;
  const saved = settings.value?.data_folder;
  if (saved === undefined) return ok(flintData);
  const available = folderExists(saved);
  if (!available.ok) return available;
  if (!available.value) return ok(flintData);
  const paths = platform === "win32" ? win32 : posix;
  const janData = joinClientPath(root, platform, "Jan", "data");
  return paths.relative(janData, saved) === ""
    ? resolveSharedJanFolder(janData, flintConfig, flintData, platform)
    : absoluteClientRoot(
        saved,
        `data_folder in ${settingsPath}`,
        "Flint",
        platform,
      );
};

export const flintLocation = (
  context: ClientPathContext,
): Result<ClientLocation, ClientPathFailure> => {
  const folder = flintDataFolder(context);
  if (!folder.ok) return folder;
  return ok({
    configPath: joinClientPath(
      folder.value,
      context.platform,
      "mcp_config.json",
    ),
    markerPath: joinClientPath(
      folder.value,
      context.platform,
      "flint-profile.json",
    ),
  });
};

export const flintSkillDirectory = (
  context: ClientPathContext,
): ClientPathResult => {
  const folder = flintDataFolder(context);
  return folder.ok
    ? ok(
        joinClientPath(
          folder.value,
          context.platform,
          "agent-workspace",
          "skills",
        ),
      )
    : folder;
};

export const flintDiscoveryPaths = (
  context: ClientPathContext,
): readonly string[] => {
  const location = flintLocation(context);
  return location.ok ? [location.value.markerPath] : [];
};
