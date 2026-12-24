import { readFileSync, statSync } from "node:fs";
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

const readFlintJson = <Output>(
  path: string,
  schema: z.ZodType<Output>,
): Result<Output | undefined, ClientPathFailure> => {
  try {
    return ok(schema.parse(JSON.parse(readFileSync(path, "utf8"))));
  } catch (cause: unknown) {
    if (isMissingPathError(cause)) return ok(undefined);
    return err({
      path,
      message: `${path} could not be read, so REA cannot establish which data folder Flint uses: ${errorMessage(cause)}. Repair that file, then rerun.`,
    });
  }
};

const pathExists = (path: string): boolean => {
  try {
    return statSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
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
    ["copy", "move"].includes(migration.value.mode) &&
    pathExists(migration.value.destination.data_folder)
  )
    return ok(migration.value.destination.data_folder);
  const choice = readFlintJson(
    joinClientPath(flintConfig, platform, "legacy_data_decision.json"),
    janDataDecisionSchema,
  );
  if (!choice.ok) return choice;
  if (choice.value !== undefined)
    return ok(choice.value.decision === "use" ? janData : flintData);
  const flintRanThere =
    migration.value !== undefined ||
    FLINT_RUN_MARKERS.some((marker) =>
      pathExists(joinClientPath(janData, platform, marker)),
    );
  return ok(flintRanThere ? janData : flintData);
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
  if (saved === undefined || !pathExists(saved)) return ok(flintData);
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
