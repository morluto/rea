import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { isMissingPathError } from "../filesystem/isMissingPathError.js";
import { isEnoentError } from "./ClientConfigPath.js";
import type {
  ClientRegistrationConnectionProfile,
  NativeStdioIncompatibility,
} from "./ClientRegistrationProfile.js";
import { dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { err, ok, type Result } from "../domain/result.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import {
  absoluteCallerPath,
  appendCallerPath,
  hasParentTraversal,
  isQualifiedCallerPath,
} from "../filesystem/callerPath.js";
import {
  absoluteClientRoot,
  clientPathDependence,
  absoluteXdgConfigHome,
  joinClientPath,
  mcporterExpandHome,
  mcporterXdgConfigHome,
  vscodeUserDirectory,
  xdgConfigHomeOrDefault,
} from "./ClientConfigRoots.js";
import {
  kiloDefaultLocation,
  kiloGlobalLocation,
  type KiloLocationContext,
} from "./KiloClientLocation.js";
import { windowsAppDataRoots } from "./MsixPackageStorage.js";
import {
  mimoCodeFlagSet,
  mimoCodeImportsClaudeCodeServers,
} from "./MimoCodeClaudeImport.js";
import { errorMessage } from "../kernel/errorMessage.js";

import type {
  ClientDefinitionBase,
  ClientDefinitionLocation,
  ClientLayeredLocation,
  ClientLocation,
  ClientPathContext,
  ClientPathFailure,
  ClientPathResult,
  PiProjectSettings,
  SetupClient,
} from "./SupportedClients.js";

const OMP_PROFILE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const OMP_RESERVED_PROFILE =
  /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/iu;

/**
 * The OMP agent directory whose `mcp.json` holds user-scope MCP servers. OMP
 * joins PI_CONFIG_DIR to the home directory, and a named profile ignores
 * PI_CODING_AGENT_DIR. Relative overrides use the setup process working directory.
 */
export const ompAgentDirectory = (
  context: ClientPathContext,
): ClientPathResult => {
  const pathApi = context.platform === "win32" ? win32 : posix;
  const root = pathApi.join(context.home, context.env.PI_CONFIG_DIR || ".omp");
  // OMP_PROFILE wins even when empty. Match OMP's validation on every host.
  const profile = (context.env.OMP_PROFILE ?? context.env.PI_PROFILE)?.trim();
  if (profile !== undefined && profile !== "" && profile !== "default") {
    if (
      !OMP_PROFILE_NAME.test(profile) ||
      profile.endsWith(".") ||
      OMP_RESERVED_PROFILE.test(profile)
    )
      return err({
        path: root,
        message: `Invalid OMP profile ${JSON.stringify(profile)}: names must match ^[a-z0-9][a-z0-9._-]{0,63}$, cannot end with ".", and cannot be a Windows reserved device name (CON, PRN, AUX, NUL, COM0-9, LPT0-9, including extensions). Repair OMP_PROFILE or PI_PROFILE before configuring OMP.`,
      });
    return ok(pathApi.join(root, "profiles", profile, "agent"));
  }
  const override = context.env.PI_CODING_AGENT_DIR;
  return ok(
    override
      ? pathApi.isAbsolute(override)
        ? pathApi.resolve(override)
        : resolve(override)
      : pathApi.join(root, "agent"),
  );
};

/**
 * Pi's public getAgentDir()/normalizePath semantics, not OMP's profiles.
 * Keep relative overrides relative: filesystem consumers resolve them in cwd.
 */
export const piAgentDirectory = ({
  home,
  platform,
  env,
}: ClientPathContext): string => {
  const paths = platform === "win32" ? win32 : posix;
  let directory = env.PI_CODING_AGENT_DIR;
  if (!directory) return paths.join(home, ".pi", "agent");
  if (
    platform === "win32" &&
    directory.startsWith("/") &&
    !directory.startsWith("//") &&
    !directory.includes("\\")
  ) {
    const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/iu.exec(
      directory,
    );
    if (drive !== null)
      directory = `${drive[1]?.toUpperCase()}:\\${drive[2]?.replaceAll("/", "\\") ?? ""}`;
  }
  if (directory === "~") return home;
  if (
    directory.startsWith("~/") ||
    (platform === "win32" && directory.startsWith("~\\"))
  )
    return paths.join(home, directory.slice(2));
  if (directory.startsWith("file://"))
    return fileURLToPath(directory, { windows: platform === "win32" });
  return directory;
};

export const piProjectSettings = (
  context: ClientPathContext,
): PiProjectSettings => {
  const paths = context.platform === "win32" ? win32 : posix;
  const agentDirectory = piAgentDirectory(context);
  return {
    trustPath: paths.join(agentDirectory, "trust.json"),
    settingsPath: paths.join(agentDirectory, "settings.json"),
  };
};

export const MIMO_CODE_PROJECT_FILE_NAMES: readonly string[] = [
  "mimocode.json",
  "mimocode.jsonc",
];

export const MASTRA_CODE_CONFIGURATION_PATH = [
  ".mastracode",
  "mcp.json",
] as const;

export interface ProjectRootLookupFailure {
  readonly kind: "unknown_project_root";
  readonly scope: "project";
  readonly path: string;
  readonly detail: string;
}

/** Directories from the Git root down to cwd, or only cwd outside a repository. */
const gitAncestorDirectories = (
  projectDirectory: string,
  paths: Pick<typeof posix, "dirname" | "join">,
  clientLabel: string,
  mimoHome?: string,
): Result<readonly string[], ProjectRootLookupFailure> => {
  const directories = [projectDirectory];
  let current = projectDirectory;
  for (;;) {
    const marker = paths.join(current, ".git");
    try {
      lstatSync(marker);
      if (
        mimoHome !== undefined &&
        (current === mimoHome || current === paths.dirname(current))
      )
        return ok([projectDirectory]);
      return ok(directories.reverse());
    } catch (cause: unknown) {
      if (!isEnoentError(cause))
        return err({
          kind: "unknown_project_root",
          scope: "project",
          path: marker,
          detail: `${clientLabel}'s repository root could not be established because ${marker} could not be inspected: ${errorMessage(cause)}.`,
        });
    }
    const parent = paths.dirname(current);
    if (parent === current)
      return ok(
        mimoHome === undefined ? [projectDirectory] : directories.reverse(),
      );
    current = parent;
    directories.push(current);
  }
};

const gitProjectConfigurationPaths = (
  projectDirectory: string,
  paths: Pick<typeof posix, "dirname" | "join">,
  clientLabel: string,
  relativeFiles: readonly string[],
): Result<readonly string[], ProjectRootLookupFailure> => {
  const directories = gitAncestorDirectories(
    projectDirectory,
    paths,
    clientLabel,
  );
  return directories.ok
    ? ok(
        directories.value.flatMap((directory) =>
          relativeFiles.map((file) => paths.join(directory, file)),
        ),
      )
    : directories;
};

/** A JSON file directly inside a Kiro `agents` directory. */
export const isKiroAgentConfigurationPath = (
  path: string,
  platform: NodeJS.Platform,
): boolean => {
  const paths = platform === "win32" ? win32 : posix;
  const parent = paths.basename(paths.dirname(path));
  const name = paths.basename(path);
  const agents =
    platform === "win32"
      ? parent.toLowerCase() === "agents"
      : parent === "agents";
  const json =
    platform === "win32"
      ? name.toLowerCase().endsWith(".json")
      : name.endsWith(".json");
  return agents && json;
};

/** JSON files directly in a Kiro `agents` directory, in code-point order. */
export const kiroAgentConfigurationFiles = (
  directory: string,
  platform: NodeJS.Platform,
): Result<readonly string[], ProjectRootLookupFailure> => {
  const paths = platform === "win32" ? win32 : posix;
  const listed = (() => {
    try {
      return ok(readdirSync(directory, { withFileTypes: true }));
    } catch (cause: unknown) {
      if (isEnoentError(cause)) return ok(undefined);
      return err({
        kind: "unknown_project_root" as const,
        scope: "project" as const,
        path: directory,
        detail: `Kiro agent configuration in ${directory} could not be inspected: ${errorMessage(cause)}.`,
      });
    }
  })();
  if (!listed.ok) return listed;
  if (listed.value === undefined) return ok([]);
  const jsonName = (name: string): boolean =>
    platform === "win32"
      ? name.toLowerCase().endsWith(".json")
      : name.endsWith(".json");
  return ok(
    listed.value
      .flatMap((entry) =>
        (!entry.isFile() && !entry.isSymbolicLink()) || !jsonName(entry.name)
          ? []
          : [entry.name],
      )
      .sort(compareUnicodeCodePoints)
      .map((name) => paths.join(directory, name)),
  );
};

/**
 * Kiro's working-directory settings, then profile agent files, then workspace
 * agent files. A later file replaces the same-named server.
 */
const kiroProjectConfigurationPaths = (
  projectDirectory: string,
  platform: NodeJS.Platform,
  markerPath: string | undefined,
): Result<readonly string[], ProjectRootLookupFailure> => {
  const paths = platform === "win32" ? win32 : posix;
  const workspaceAgents = kiroAgentConfigurationFiles(
    paths.join(projectDirectory, ".kiro", "agents"),
    platform,
  );
  if (!workspaceAgents.ok) return workspaceAgents;
  const userAgents =
    markerPath === undefined
      ? ok([])
      : kiroAgentConfigurationFiles(paths.join(markerPath, "agents"), platform);
  if (!userAgents.ok) return userAgents;
  return ok([
    paths.join(projectDirectory, ".kiro", "settings", "mcp.json"),
    ...userAgents.value,
    ...workspaceAgents.value,
  ]);
};

const AMP_SETTINGS_FILES = ["settings.json", "settings.jsonc"] as const;

/** An inaccessible settings file can still be the selected source. */
const mayHaveAmpSettings = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch (cause: unknown) {
    return !isMissingPathError(cause);
  }
};

/** Amp reads the nearest workspace file up to the Git root, or only cwd outside Git. */
const ampWorkspaceSettingsPath = (
  projectDirectory: string,
  paths: typeof posix,
): Result<readonly string[], ProjectRootLookupFailure> => {
  const settingsIn = (directory: string) =>
    AMP_SETTINGS_FILES.map((name) => paths.join(directory, ".amp", name)).find(
      mayHaveAmpSettings,
    );
  const workingSettings = settingsIn(projectDirectory);
  const fallback = paths.join(projectDirectory, ".amp", AMP_SETTINGS_FILES[0]);
  let nearest = workingSettings;
  let current = projectDirectory;
  for (;;) {
    const marker = paths.join(current, ".git");
    try {
      lstatSync(marker);
      return ok([nearest ?? fallback]);
    } catch (cause: unknown) {
      if (!isMissingPathError(cause))
        return err({
          kind: "unknown_project_root",
          scope: "project",
          path: marker,
          detail: `Amp's repository root could not be established because ${marker} could not be inspected: ${errorMessage(cause)}.`,
        });
    }
    const parent = paths.dirname(current);
    if (parent === current) return ok([workingSettings ?? fallback]);
    current = parent;
    nearest ??= settingsIn(current);
  }
};

/**
 * Devin loads shared and then local settings in each directory, from the
 * nearest Git or Jujutsu root down to cwd. Outside a project it reads only cwd.
 */
const devinProjectConfigurationPaths = (
  projectDirectory: string,
  paths: typeof posix,
): Result<readonly string[], ProjectRootLookupFailure> => {
  const filesIn = (directory: string) =>
    ["mcp_config.json", "mcp_config.local.json"].map((name) =>
      paths.join(directory, ".devin", name),
    );
  const directories = [projectDirectory];
  let current = projectDirectory;
  for (;;) {
    for (const marker of [".git", ".jj"]) {
      const path = paths.join(current, marker);
      try {
        lstatSync(path);
        return ok(directories.reverse().flatMap(filesIn));
      } catch (cause: unknown) {
        if (!isMissingPathError(cause))
          return err({
            kind: "unknown_project_root",
            scope: "project",
            path,
            detail: `Devin's project boundary at ${path} could not be inspected: ${errorMessage(cause)}.`,
          });
      }
    }
    const parent = paths.dirname(current);
    if (parent === current) return ok(filesIn(projectDirectory));
    current = parent;
    directories.push(current);
  }
};

/** Native MiMo project file names, including the Git ancestors when requested. */
export const mimoCodeProjectConfigurationPaths = (
  projectDirectory: string,
  paths: typeof posix,
  home: string | undefined,
  gitEnabled = true,
): Result<readonly string[], ProjectRootLookupFailure> => {
  const ancestors = gitEnabled
    ? gitAncestorDirectories(projectDirectory, paths, "MiMo Code", home)
    : ok([projectDirectory]);
  if (!ancestors.ok) return ancestors;
  const filesIn = (directory: string) =>
    MIMO_CODE_PROJECT_FILE_NAMES.map((name) => paths.join(directory, name));
  // Direct files load root first, then .mimocode folders load nearest first.
  return ok([
    ...ancestors.value.flatMap(filesIn),
    ...[...ancestors.value]
      .reverse()
      .flatMap((directory) => filesIn(paths.join(directory, ".mimocode"))),
  ]);
};

/** Native cwd-relative candidates in load order. This provides no write authority. */
export const clientProjectConfigurationPaths = (
  client: Pick<SetupClient, "name" | "format" | "mimoCodeProject"> & {
    readonly markerPath?: string;
  },
  projectDirectory: string,
  platform: NodeJS.Platform,
  purpose: "registration" | "discovery" | "uninstall" = "registration",
): Result<readonly string[], ProjectRootLookupFailure> => {
  if (!isQualifiedCallerPath(projectDirectory, platform)) return ok([]);
  const paths = platform === "win32" ? win32 : posix;
  if (client.format === "amp")
    return ampWorkspaceSettingsPath(projectDirectory, paths);
  if (client.format === "pi")
    return ok([paths.join(projectDirectory, ".pi", "mcp.json")]);
  if (client.name === "devin")
    return devinProjectConfigurationPaths(projectDirectory, paths);
  if (client.name === "antigravity")
    return gitProjectConfigurationPaths(
      projectDirectory,
      paths,
      "Antigravity",
      [".agents/mcp_config.json"],
    );
  if (client.format === "mastracode" && purpose !== "uninstall")
    return ok([
      // A shared .mcp.json alone does not establish Mastra Code applicability.
      ...(purpose === "discovery"
        ? []
        : [paths.join(projectDirectory, ".mcp.json")]),
      paths.join(projectDirectory, ...MASTRA_CODE_CONFIGURATION_PATH),
    ]);
  if (client.name === "copilot_cli")
    // In each directory, .mcp.json replaces entries from .github/mcp.json.
    return gitProjectConfigurationPaths(
      projectDirectory,
      paths,
      "GitHub Copilot CLI",
      [".github/mcp.json", ".mcp.json"],
    );
  if (client.name === "codex")
    return gitProjectConfigurationPaths(projectDirectory, paths, "Codex", [
      ".codex/config.toml",
    ]);
  if (client.name === "kiro")
    return kiroProjectConfigurationPaths(
      projectDirectory,
      platform,
      client.markerPath,
    );
  if (client.format === "mimo_code") {
    const settings = client.mimoCodeProject;
    if (purpose === "uninstall" || settings?.enabled === false) return ok([]);
    return mimoCodeProjectConfigurationPaths(
      projectDirectory,
      paths,
      settings?.home,
      settings?.gitEnabled,
    );
  }
  if (client.format !== "opencode") return ok([]);
  const directories: string[] = [];
  let current = projectDirectory;
  for (;;) {
    directories.push(current);
    const parent = paths.dirname(current);
    if (current === parent) break;
    current = parent;
  }
  directories.reverse();
  const names = ["opencode.json", "opencode.jsonc"];
  // OpenCode loads all direct files before visiting any nested .opencode directory.
  return ok([
    ...directories.flatMap((directory) =>
      names.map((name) => paths.join(directory, name)),
    ),
    ...directories.flatMap((directory) =>
      names.map((name) => paths.join(directory, ".opencode", name)),
    ),
  ]);
};

export const copilotDirectory = ({
  home,
  platform,
  env,
}: ClientPathContext): string =>
  env.COPILOT_HOME ||
  (platform === "win32" ? win32 : posix).join(home, ".copilot");

export const commandCodeDirectory = ({
  home,
  platform,
}: ClientPathContext): string =>
  (platform === "win32" ? win32 : posix).join(home, ".commandcode");

/**
 * OpenCode appends `OPENCODE_CONFIG_DIR` only when the value is non-empty.
 * An empty variable is the same as unset and leaves the XDG directory in place.
 */
const openCodeOverrideDirectory = (
  env: ClientPathContext["env"],
): string | undefined => {
  const directory = env.OPENCODE_CONFIG_DIR;
  return directory === undefined || directory === "" ? undefined : directory;
};

const resolveForPlatformIfQualified = (
  base: string,
  platform: NodeJS.Platform,
  ...segments: string[]
): string => {
  const pathApi = platform === "win32" ? win32 : posix;
  return isQualifiedCallerPath(base, platform)
    ? pathApi.resolve(base, ...segments)
    : resolve(base, ...segments);
};

export const opencodeDirectory = (context: ClientPathContext): string =>
  openCodeOverrideDirectory(context.env) ??
  joinClientPath(xdgConfigHomeOrDefault(context), context.platform, "opencode");

const openCodeExplicitConfigPath = ({
  platform,
  env,
}: ClientPathContext): string | undefined =>
  env.OPENCODE_CONFIG
    ? resolveForPlatformIfQualified(env.OPENCODE_CONFIG, platform)
    : undefined;

const openCodeDirectoryConfigPaths = (
  directory: string,
  platform: NodeJS.Platform,
): readonly string[] => [
  resolveForPlatformIfQualified(directory, platform, "opencode.json"),
  resolveForPlatformIfQualified(directory, platform, "opencode.jsonc"),
];

/**
 * OpenCode's system files in load order. They override user and project files.
 */
export const openCodeSystemConfigPaths = (
  context: ClientPathContext,
): readonly string[] => {
  const directory =
    context.systemPaths?.openCodeSystemDirectory ??
    (context.platform === "win32"
      ? win32.join(context.env.PROGRAMDATA || "C:\\ProgramData", "opencode")
      : context.platform === "darwin"
        ? "/Library/Application Support/opencode"
        : "/etc/opencode");
  return openCodeDirectoryConfigPaths(directory, context.platform);
};

/**
 * macOS managed preference candidates, which override the system files. The
 * first present one applies: a user's profile replaces the machine-wide one.
 */
export const openCodeManagedPreferencePaths = (
  context: ClientPathContext,
  user: string | undefined,
): readonly string[] => {
  if (context.platform !== "darwin") return [];
  const directory =
    context.systemPaths?.openCodeManagedPreferencesDirectory ??
    "/Library/Managed Preferences";
  const file = "ai.opencode.managed.plist";
  return [
    ...(user === undefined ? [] : [posix.join(directory, user, file)]),
    posix.join(directory, file),
  ];
};

export const openCodeUserOverridePaths = (
  context: ClientPathContext,
): readonly string[] => {
  const file = openCodeExplicitConfigPath(context);
  const directory = openCodeOverrideDirectory(context.env);
  return [
    ...(file === undefined ? [] : [file]),
    ...(directory === undefined
      ? []
      : openCodeDirectoryConfigPaths(directory, context.platform)),
  ];
};

/** OpenCode loads global JSON before JSONC, then explicit file and directory overrides. */
export const openCodeConfigurationPaths = (
  context: ClientPathContext,
): readonly string[] => {
  const directory = joinClientPath(
    xdgConfigHomeOrDefault(context),
    context.platform,
    "opencode",
  );
  const paths = [
    resolveForPlatformIfQualified(directory, context.platform, "config.json"),
    ...openCodeDirectoryConfigPaths(directory, context.platform),
    ...openCodeUserOverridePaths(context),
  ];
  return paths;
};

/** Whether a configuration layer may exist; only a missing path is absent. */
const layerPresent = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch (cause: unknown) {
    return !isEnoentError(cause);
  }
};

export const existingOpenCodeConfigPath = (
  context: ClientPathContext,
): string => {
  // The selected directory is loaded after an explicit file by OpenCode V1.
  const overrideDirectory = openCodeOverrideDirectory(context.env);
  const explicitPath = openCodeExplicitConfigPath(context);
  const candidates =
    overrideDirectory !== undefined
      ? openCodeDirectoryConfigPaths(overrideDirectory, context.platform)
      : explicitPath !== undefined
        ? [explicitPath]
        : openCodeDirectoryConfigPaths(
            opencodeDirectory(context),
            context.platform,
          );
  return (
    [...candidates].reverse().find(layerPresent) ??
    resolveForPlatformIfQualified(
      overrideDirectory !== undefined
        ? joinClientPath(overrideDirectory, context.platform, "opencode.json")
        : (explicitPath ??
            joinClientPath(
              opencodeDirectory(context),
              context.platform,
              "opencode.json",
            )),
      context.platform,
    )
  );
};

/**
 * MiMo Code's global folder (`resolveMimocodeHome`): a non-empty
 * `MIMOCODE_HOME` selects `<MIMOCODE_HOME>/config`, otherwise xdg-basedir's
 * `XDG_CONFIG_HOME || ~/.config` on every platform. MiMo Code rejects a
 * relative `MIMOCODE_HOME` and resolves a relative `XDG_CONFIG_HOME` against
 * its own working directory, so setup refuses both.
 */
const mimoCodeConfigDirectory = ({
  home,
  platform,
  env,
}: ClientPathContext): ClientPathResult => {
  if (env.MIMOCODE_HOME) {
    const root = absoluteClientRoot(
      env.MIMOCODE_HOME,
      "MIMOCODE_HOME",
      "MiMo Code",
      platform,
    );
    return root.ok
      ? ok(appendCallerPath(root.value, "config", platform))
      : root;
  }
  const xdg = env.XDG_CONFIG_HOME
    ? absoluteClientRoot(
        env.XDG_CONFIG_HOME,
        "XDG_CONFIG_HOME",
        "MiMo Code",
        platform,
      )
    : ok(appendCallerPath(home, ".config", platform));
  return xdg.ok ? ok(appendCallerPath(xdg.value, "mimocode", platform)) : xdg;
};

/** MiMo Code's global files, which it merges in this order. */
const mimoCodeGlobalFiles = (
  directory: string,
  platform: NodeJS.Platform,
): readonly [string, string, string] => [
  appendCallerPath(directory, "config.json", platform),
  appendCallerPath(directory, "mimocode.json", platform),
  appendCallerPath(directory, "mimocode.jsonc", platform),
];

/**
 * MiMo Code's own writer edits the last global file that exists, which is
 * also the one it loads last, and creates `mimocode.jsonc` otherwise.
 */
export const mimoCodeLocation = (
  context: ClientPathContext,
): Result<ClientLocation, ClientPathFailure> => {
  const directory = mimoCodeConfigDirectory(context);
  if (!directory.ok) return directory;
  const files = mimoCodeGlobalFiles(directory.value, context.platform);
  return ok({
    configPath: [...files].reverse().find(layerPresent) ?? files[2],
    markerPath: directory.value,
  });
};

export const mimoCodeConfigPaths = (
  context: ClientPathContext,
): readonly string[] => {
  const directory = mimoCodeConfigDirectory(context);
  return directory.ok
    ? mimoCodeGlobalFiles(directory.value, context.platform)
    : [];
};

export const mimoCodeProjectSettings = ({
  home,
  env,
}: ClientPathContext): NonNullable<SetupClient["mimoCodeProject"]> => ({
  home,
  enabled: !mimoCodeFlagSet(env.MIMOCODE_DISABLE_PROJECT_CONFIG),
  gitEnabled: !mimoCodeFlagSet(env.MIMOCODE_DISABLE_GIT),
});

/** MiMo Code reads Claude Code's file from `HOME`, ignoring `CLAUDE_CONFIG_DIR`. */
export const mimoCodeClaudeCodeImport = ({
  home,
  platform,
  env,
}: ClientPathContext): NonNullable<SetupClient["claudeCodeImport"]> => ({
  path: appendCallerPath(home, ".claude.json", platform),
  enabled: mimoCodeImportsClaudeCodeServers(env),
});

export const geminiSettings = ({
  home,
  platform,
  env,
}: ClientPathContext): NonNullable<SetupClient["geminiSettings"]> => {
  const pathApi = platform === "win32" ? win32 : posix;
  const system =
    env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ||
    (platform === "darwin"
      ? "/Library/Application Support/GeminiCli/settings.json"
      : platform === "win32"
        ? "C:\\ProgramData\\gemini-cli\\settings.json"
        : "/etc/gemini-cli/settings.json");
  const trustOverride =
    env.GEMINI_RESTRICTED_MODE === "true" ||
    env.GEMINI_CLI_TRUST_WORKSPACE === "false"
      ? false
      : env.GEMINI_CLI_TRUST_WORKSPACE === "true"
        ? true
        : undefined;
  return {
    systemPath: system,
    defaultsPath:
      env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH ||
      pathApi.join(pathApi.dirname(system), "system-defaults.json"),
    workspaceDirectory: process.cwd(),
    trustedFoldersPath:
      env.GEMINI_CLI_TRUSTED_FOLDERS_PATH ||
      pathApi.join(
        env.GEMINI_CLI_HOME || home,
        ".gemini",
        "trustedFolders.json",
      ),
    ...(trustOverride === undefined ? {} : { trustOverride }),
    platform,
  };
};

export const devinDirectory = ({
  home,
  platform,
  env,
}: ClientPathContext): string =>
  platform === "win32"
    ? joinClientPath(windowsAppDataRoots(home, env).roaming, platform, "devin")
    : posix.join(xdgConfigHomeOrDefault({ home, env }), "devin");

/** The Cline extension's settings in one editor's global storage. */
export const clineSettingsDirectory =
  (dataFolder: string) =>
  (context: ClientPathContext): string => {
    const userDir = vscodeUserDirectory(context, dataFolder);
    return joinClientPath(
      userDir,
      context.platform,
      "globalStorage",
      "saoudrizwan.claude-dev",
      "settings",
    );
  };
export const clineVscodeSettingsDirectory = clineSettingsDirectory("Code");

/** Flathub's Zed (`dev.zed.Zed`) gets this XDG_CONFIG_HOME inside its sandbox. */
const ZED_FLATPAK_CONFIG = [".var", "app", "dev.zed.Zed", "config"] as const;

const clientPathPresent = (
  path: string,
  client: string,
): Result<boolean, ClientPathFailure> => {
  try {
    lstatSync(path);
    return ok(true);
  } catch (cause: unknown) {
    if (isEnoentError(cause)) return ok(false);
    return err({
      path,
      message: `Cannot determine whether ${path} exists: ${errorMessage(cause)}. Repair its access before configuring ${client}.`,
    });
  }
};

/** Whether two existing paths resolve to the same folder, by device and inode. */
const sameDirectory = (
  first: string,
  second: string,
): Result<boolean, ClientPathFailure> => {
  const identities: { dev: bigint; ino: bigint }[] = [];
  for (const path of [first, second]) {
    try {
      const { dev, ino } = statSync(path, { bigint: true });
      identities.push({ dev, ino });
    } catch (cause: unknown) {
      return err({
        path,
        message: `Cannot resolve ${path}: ${errorMessage(cause)}. Repair it before configuring Zed.`,
      });
    }
  }
  const [a, b] = identities;
  return ok(
    a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino,
  );
};

/**
 * Zed's `paths::config_dir`. On Windows it reads the RoamingAppData known
 * folder, which APPDATA normally names. On Linux and FreeBSD,
 * `FLATPAK_XDG_CONFIG_HOME` wins, then `dirs::config_dir`, which admits only an
 * absolute XDG_CONFIG_HOME. A Flathub Zed reads its sandbox's config folder,
 * so REA uses it when only that folder exists and refuses to guess when a
 * native configuration exists too.
 */
export const zedLocation = ({
  home,
  platform,
  env,
}: ClientPathContext): Result<ClientLocation, ClientPathFailure> => {
  const pathApi = platform === "win32" ? win32 : posix;
  const at = (directory: string): ClientLocation => ({
    configPath: pathApi.join(directory, "settings.json"),
    markerPath: directory,
  });
  if (platform === "darwin")
    return ok(at(pathApi.join(home, ".config", "zed")));
  if (platform === "win32")
    return ok(at(join(windowsAppDataRoots(home, env).roaming, "Zed")));
  const flatpakOverride = env.FLATPAK_XDG_CONFIG_HOME;
  if (flatpakOverride) {
    const selected = absoluteClientRoot(
      flatpakOverride,
      "FLATPAK_XDG_CONFIG_HOME",
      "Zed",
      platform,
    );
    return selected.ok ? ok(at(pathApi.join(selected.value, "zed"))) : selected;
  }
  const native = pathApi.join(absoluteXdgConfigHome({ home, env }), "zed");
  const sandboxed = pathApi.join(home, ...ZED_FLATPAK_CONFIG, "zed");
  const flatpak = clientPathPresent(sandboxed, "Zed");
  if (!flatpak.ok) return flatpak;
  if (!flatpak.value) return ok(at(native));
  const nativePresent = clientPathPresent(native, "Zed");
  if (!nativePresent.ok) return nativePresent;
  if (!nativePresent.value) return ok(at(sandboxed));
  // XDG_CONFIG_HOME or a link may make both names one folder.
  const same = sameDirectory(native, sandboxed);
  if (!same.ok) return same;
  return same.value
    ? ok(at(native))
    : err({
        path: sandboxed,
        message: `Both ${native} and the Flatpak Zed folder ${sandboxed} exist, so REA cannot tell which Zed you use. Remove the configuration of the Zed you no longer use, then configure Zed again.`,
      });
};

/**
 * MCPorter's home layer (`listConfigLayerPaths`): a non-empty
 * `MCPORTER_CONFIG` is the only file it loads; otherwise the first existing of
 * the XDG and legacy `~/.mcporter` candidates (`mcporterConfigCandidates`),
 * where only an absolute `XDG_CONFIG_HOME` counts. A new file goes where
 * `mcporter config add --scope home` puts it. A relative `MCPORTER_CONFIG`
 * follows each invocation's directory, which REA cannot know.
 */
export const mcporterLocation = ({
  home,
  platform,
  env,
}: ClientPathContext): Result<ClientLocation, ClientPathFailure> => {
  const pathApi = platform === "win32" ? win32 : posix;
  const legacy = pathApi.join(home, ".mcporter");
  const selected = env.MCPORTER_CONFIG?.trim();
  if (selected) {
    const path = mcporterExpandHome(selected, home, platform);
    // MCPorter applies path.resolve: `..` collapses lexically, not through
    // links. The selected file is also the evidence that MCPorter is in use.
    const absolute = absoluteClientRoot(
      path,
      "MCPORTER_CONFIG",
      "MCPorter",
      platform,
    );
    return absolute.ok
      ? ok({
          configPath: pathApi.resolve(absolute.value),
          markerPath: pathApi.resolve(absolute.value),
        })
      : absolute;
  }
  const configHome = mcporterXdgConfigHome({ home, platform, env });
  const base =
    configHome === undefined ? legacy : pathApi.join(configHome, "mcporter");
  const candidates = [base, ...(base === legacy ? [] : [legacy])].flatMap(
    (directory) => [
      pathApi.join(directory, "mcporter.json"),
      pathApi.join(directory, "mcporter.jsonc"),
    ],
  );
  for (const candidate of candidates) {
    const present = clientPathPresent(candidate, "MCPorter");
    if (!present.ok) return present;
    // The loaded file's folder is the evidence, even when it is the legacy one.
    if (present.value)
      return ok({
        configPath: candidate,
        markerPath: pathApi.dirname(candidate),
      });
  }
  return ok({
    configPath: pathApi.join(base, "mcporter.json"),
    markerPath: base,
  });
};

/** mcporter getUrl's native nullish priority; an empty first value suppresses later aliases. */
export const MCPORTER_URL_FIELDS = [
  "baseUrl",
  "base_url",
  "url",
  "serverUrl",
  "server_url",
] as const;
export const MCPORTER_STDIO_INCOMPATIBILITIES: readonly NativeStdioIncompatibility[] =
  [
    // RawEntrySchema admits only optional strings, including an empty string.
    ...MCPORTER_URL_FIELDS.map((field): NativeStdioIncompatibility => ({
      kind: "invalid-string",
      field,
    })),
    ...MCPORTER_URL_FIELDS.map((field, index): NativeStdioIncompatibility =>
      index === 0
        ? { kind: "truthy", field }
        : {
            kind: "all",
            conditions: [
              ...MCPORTER_URL_FIELDS.slice(0, index).map(
                (prior): NativeStdioIncompatibility => ({
                  kind: "nullish",
                  field: prior,
                }),
              ),
              { kind: "truthy", field },
            ],
          },
    ),
  ];

/**
 * Amp's user settings: `settings.json` or `settings.jsonc` in
 * `~/.config/amp` on every platform. Amp does not document which one wins
 * when both exist, so that case stays unresolved.
 */
export const ampLocation = ({
  home,
  platform,
}: ClientPathContext): Result<ClientLocation, ClientPathFailure> => {
  const pathApi = platform === "win32" ? win32 : posix;
  const directory = pathApi.join(home, ".config", "amp");
  const candidates = AMP_SETTINGS_FILES.map((name) =>
    pathApi.join(directory, name),
  );
  const present: string[] = [];
  for (const candidate of candidates) {
    const found = clientPathPresent(candidate, "Amp");
    if (!found.ok) return found;
    if (found.value) present.push(candidate);
  }
  if (present.length > 1)
    return err({
      path: directory,
      message: `Both ${candidates[0]} and ${candidates[1]} exist, and Amp does not document which one it reads. Merge them into one file before configuring Amp.`,
    });
  return ok({
    configPath: present[0] ?? pathApi.join(directory, "settings.json"),
    markerPath: directory,
  });
};

/**
 * fx's profile folder (`useFxHome`): a non-empty `FX_HOME` must be absolute
 * and name neither the root nor the home folder, ignoring trailing slashes;
 * otherwise `~/.fx`. fx refuses an invalid value, so REA does too.
 */
export const fxLocation = ({
  home,
  platform,
  env,
}: ClientPathContext): Result<ClientLocation, ClientPathFailure> => {
  const value = env.FX_HOME;
  const pathApi = platform === "win32" ? win32 : posix;
  if (!value) {
    const directory = pathApi.join(home, ".fx");
    return ok({
      configPath: pathApi.join(directory, "mcp.json"),
      markerPath: directory,
    });
  }
  const trailingSeparators = platform === "win32" ? /[\\/]+$/u : /\/+$/u;
  const trimmed = value.replace(trailingSeparators, "");
  // fx opens FX_HOME as written, so `.` and `..` resolve through links on the
  // filesystem. Refusing them keeps REA's file and its root/home check on the
  // folder fx opens, so the private profile mode can never land on home.
  const dotSegment = trimmed
    .split(/[\\/]/u)
    .some((segment) => segment === "." || segment === "..");
  const normalizedTarget =
    platform === "win32" ? pathApi.normalize(trimmed) : trimmed;
  const normalizedHome = (
    platform === "win32" ? pathApi.normalize(home) : home
  ).replace(trailingSeparators, "");
  if (
    !pathApi.isAbsolute(value) ||
    trimmed.length === 0 ||
    dotSegment ||
    pathApi.parse(trimmed).root === trimmed ||
    normalizedTarget === normalizedHome
  )
    return err({
      path: value,
      message:
        "FX_HOME must be an absolute path without . or .. segments, other than the root and home folders. Repair FX_HOME before configuring fx; no settings were written.",
    });
  return ok({
    configPath: pathApi.join(normalizedTarget, "mcp.json"),
    markerPath: normalizedTarget,
  });
};

/**
 * Kiro's global root: an absolute `KIRO_HOME` moves it, including
 * `settings/mcp.json`. Kiro ignores the variable and falls back to `~/.kiro`
 * when it is relative (or drive-less on Windows), the filesystem root, the
 * home folder, or an ancestor of home, so REA does the same instead of
 * refusing the value.
 */
export const kiroLocation = ({
  home,
  platform,
  env,
}: ClientPathContext): Result<ClientLocation, ClientPathFailure> => {
  const pathApi = platform === "win32" ? win32 : posix;
  const at = (directory: string): ClientLocation => ({
    configPath: appendCallerPath(directory, "settings/mcp.json", platform),
    markerPath: directory,
  });
  const fallback = at(appendCallerPath(home, ".kiro", platform));
  const value = env.KIRO_HOME;
  if (!value || clientPathDependence(value, platform) !== undefined)
    return ok(fallback);
  const normalized =
    platform === "win32"
      ? win32.normalize(value)
      : absoluteCallerPath(value, { platform });
  const root = pathApi.parse(normalized).root;
  const selected =
    normalized.length > root.length && normalized.endsWith(pathApi.sep)
      ? normalized.slice(0, -1)
      : normalized;
  const isRoot = (directory: string): boolean =>
    directory === pathApi.parse(directory).root ||
    // win32.parse stops at the verbatim UNC prefix, before the server and share.
    (platform === "win32" &&
      /^\\\\\?\\UNC\\[^\\]+\\[^\\]+\\?$/iu.test(directory));
  const isHomeOrAncestor = (directory: string, userHome: string): boolean => {
    const relativeHome = pathApi.relative(directory, userHome);
    return (
      relativeHome !== ".." &&
      !relativeHome.startsWith(`..${pathApi.sep}`) &&
      !pathApi.isAbsolute(relativeHome)
    );
  };
  // path.relative collapses `..` lexically. On POSIX the filesystem must
  // follow the preceding component before deciding where `..` leads.
  const canCompareLexically =
    platform === "win32" ||
    (!hasParentTraversal(selected) && !hasParentTraversal(home));
  if (
    isRoot(selected) ||
    (canCompareLexically && isHomeOrAncestor(selected, home))
  )
    return ok(fallback);
  if (platform === HOST_PLATFORM.platform) {
    let inspecting = selected;
    try {
      const physicalDirectory = realpathSync.native(selected);
      if (isRoot(physicalDirectory)) return ok(fallback);
      inspecting = home;
      const physicalHome = realpathSync.native(home);
      if (isHomeOrAncestor(physicalDirectory, physicalHome))
        return ok(fallback);
    } catch (cause: unknown) {
      if (!isEnoentError(cause))
        return err({
          path: inspecting,
          message: `Could not verify the Kiro profile path ${inspecting}: ${errorMessage(cause)}`,
        });
    }
  }
  return ok(at(selected));
};

/**
 * Mistral Vibe CLI's home: `VIBE_HOME` when non-empty (with leading `~`
 * expanded to the user's home), else `~/.vibe`. A relative or drive-less
 * `VIBE_HOME` depends on Vibe's working directory, so REA refuses it.
 */
export const vibeLocation = ({
  home,
  platform,
  env,
}: ClientPathContext): Result<ClientLocation, ClientPathFailure> => {
  const override = env.VIBE_HOME?.trim();
  const selected =
    override !== undefined && override.length > 0
      ? absoluteClientRoot(
          mcporterExpandHome(override, home, platform),
          "VIBE_HOME",
          "Mistral Vibe CLI",
          platform,
        )
      : ok(appendCallerPath(home, ".vibe", platform));
  return selected.ok
    ? ok({
        configPath: appendCallerPath(selected.value, "config.toml", platform),
        markerPath: selected.value,
      })
    : selected;
};

/**
 * Junie's home: `JUNIE_HOME` for Junie CLI, else `~/.junie`. add-mcp notes the
 * JetBrains plugin always reads `~/.junie`. Junie resolves a relative
 * `JUNIE_HOME` against its own working directory, so REA refuses one.
 */
export const junieLocation = ({
  home,
  platform,
  env,
}: ClientPathContext): Result<ClientLocation, ClientPathFailure> => {
  const pathApi = platform === "win32" ? win32 : posix;
  const selected = env.JUNIE_HOME
    ? absoluteClientRoot(env.JUNIE_HOME, "JUNIE_HOME", "Junie", platform)
    : ok(pathApi.join(home, ".junie"));
  return selected.ok
    ? ok({
        configPath: pathApi.join(selected.value, "mcp", "mcp.json"),
        markerPath: selected.value,
      })
    : selected;
};

/**
 * Goose's user configuration (`Paths::config_dir`): an absolute
 * `GOOSE_PATH_ROOT` selects `<root>/config`; otherwise etcetera's app strategy,
 * where only an absolute `XDG_CONFIG_HOME` counts.
 */
const gooseUserConfigPath = ({ home, platform, env }: ClientPathContext) => {
  const root = env.GOOSE_PATH_ROOT;
  if (root !== undefined && isQualifiedCallerPath(root, platform))
    return appendCallerPath(root, "config/config.yaml", platform);
  return platform === "win32"
    ? win32.join(
        windowsAppDataRoots(home, env).roaming,
        "Block",
        "goose",
        "config",
        "config.yaml",
      )
    : appendCallerPath(
        absoluteXdgConfigHome({ home, env }),
        "goose/config.yaml",
        platform,
      );
};

/**
 * `GOOSE_ADDITIONAL_CONFIG_FILES`, split as Rust's `env::split_paths`: `:` on
 * Unix; on Windows `;` outside double quotes, which are removed.
 */
const gooseAdditionalConfigFiles = ({
  platform,
  env,
}: Pick<ClientPathContext, "platform" | "env">): string[] => {
  const value = env.GOOSE_ADDITIONAL_CONFIG_FILES ?? "";
  if (platform !== "win32")
    return value.split(":").filter((path) => path.length > 0);
  const paths: string[] = [];
  let current = "";
  let quoted = false;
  for (const character of value) {
    if (character === '"') quoted = !quoted;
    else if (character === ";" && !quoted) {
      paths.push(current);
      current = "";
    } else current += character;
  }
  paths.push(current);
  return paths.filter((path) => path.length > 0);
};

/**
 * Goose's layers in increasing precedence (`Config::default`): the system
 * file, each `GOOSE_ADDITIONAL_CONFIG_FILES` entry, then the user file it
 * writes. A relative additional entry follows Goose's working directory, and a
 * Windows drive-less one its current drive, which REA cannot know.
 */
export const gooseLocation = (
  context: ClientPathContext,
): Result<ClientLocation, ClientPathFailure> => {
  const configPath = gooseUserConfigPath(context);
  for (const path of gooseAdditionalConfigFiles(context)) {
    const dependence = clientPathDependence(path, context.platform);
    if (dependence === "relative")
      return err({
        path,
        message: `GOOSE_ADDITIONAL_CONFIG_FILES names the relative path ${path}, which Goose resolves against its own working directory. Use absolute paths before configuring Goose.`,
      });
    if (dependence === "driveless")
      return err({
        path,
        message: `GOOSE_ADDITIONAL_CONFIG_FILES names ${path}, which has no drive, so the file Goose reads depends on its current drive. Use a path with a drive letter or a UNC path before configuring Goose.`,
      });
  }
  return ok({ configPath, markerPath: configPath });
};

/**
 * Goose's load order: the system file, each additional file, then the user
 * file it writes. An additional entry can name the user file too; Goose then
 * loads it twice, and its last load decides precedence.
 */
export const gooseConfigPaths = (context: ClientPathContext) => [
  context.systemPaths?.gooseSystemConfig ??
    (context.platform === "win32"
      ? win32.join(
          context.env.PROGRAMDATA || "C:\\ProgramData",
          "goose",
          "config.yaml",
        )
      : "/etc/goose/config.yaml"),
  ...gooseAdditionalConfigFiles(context),
  gooseUserConfigPath(context),
];

/**
 * FreeBuff's own profile directory (its `state.json` root, fixed under
 * `.config` on every platform). The shared `~/.agents` folder is not
 * FreeBuff-specific: REA's own skill installs create it, so it cannot
 * prove FreeBuff is installed.
 */
export const freebuffProfileDirectory = ({ home }: ClientPathContext): string =>
  join(home, ".config", "freebuff-desktop");

export type ClientDefinitionInput = Omit<
  ClientDefinitionBase,
  "registrationProfile"
> &
  ClientDefinitionLocation & {
    readonly registrationConnection: ClientRegistrationConnectionProfile;
  };

/** Bind native identity once while retaining the original definition's literal name. */
/**
 * Kilo resolves its configured paths against its own working directory, which
 * setup cannot know, so the table accepts only absolute ones.
 */
const kiloTableContext = (context: ClientPathContext): KiloLocationContext => ({
  root: context,
  path: (path) => {
    // Normalized as rea mcp add normalizes it, so joined layer paths compare.
    const dependence = clientPathDependence(path, context.platform);
    if (dependence === undefined)
      return absoluteCallerPath(path, { platform: context.platform });
    throw new KiloPathDependenceError(path, dependence);
  },
});

class KiloPathDependenceError extends Error {
  constructor(
    readonly path: string,
    dependence: "relative" | "driveless",
  ) {
    super(
      dependence === "relative"
        ? `Kilo's configuration path ${path} is relative, so the file Kilo reads depends on its working directory. Set an absolute path before configuring Kilo.`
        : `Kilo's configuration path ${path} has no drive, so the file Kilo reads depends on its current drive. Set a path with a drive letter or a UNC path before configuring Kilo.`,
    );
  }
}

const kiloPathFailure = (cause: unknown): ClientPathFailure => {
  if (cause instanceof KiloPathDependenceError)
    return { path: cause.path, message: cause.message };
  throw cause;
};

export const kiloLocation = (
  context: ClientPathContext,
): Result<ClientLocation, ClientPathFailure> => {
  try {
    const { configPath, markerPath } = kiloDefaultLocation(
      kiloTableContext(context),
    );
    return ok({ configPath, markerPath });
  } catch (cause: unknown) {
    return err(kiloPathFailure(cause));
  }
};

export const kiloLayeredLocation = async (
  context: ClientPathContext,
): Promise<Result<ClientLayeredLocation, ClientPathFailure>> => {
  const kilo = kiloTableContext(context);
  try {
    const location = await kiloGlobalLocation(kilo);
    if (!location.ok)
      return err({
        path: kiloDefaultLocation(kilo).markerPath,
        message: location.error.message,
        failure: location.error,
      });
    const { configPath, configPaths, inlineConfiguration } = location.value;
    return ok({
      configPath,
      configPaths,
      ...(inlineConfiguration === undefined ? {} : { inlineConfiguration }),
    });
  } catch (cause: unknown) {
    return err(kiloPathFailure(cause));
  }
};

const kiloPathList =
  (field: "configPaths" | "discoveryPaths") =>
  (context: ClientPathContext): readonly string[] => {
    try {
      return kiloDefaultLocation(kiloTableContext(context))[field];
    } catch (cause: unknown) {
      kiloPathFailure(cause);
      return [];
    }
  };

/** Candidate configuration layers in Kilo's load order. */
export const kiloCandidatePaths = kiloPathList("configPaths");

export const kiloDiscoveryPaths = kiloPathList("discoveryPaths");
