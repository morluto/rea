import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { isMissingPathError } from "../filesystem/isMissingPathError.js";
import { isEnoentError } from "./ClientConfigPath.js";
import type {
  ClientRegistrationConnectionProfile,
  NativeStdioIncompatibility,
} from "./ClientRegistrationProfile.js";
import { join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { err, ok, type Result } from "../domain/result.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import {
  absoluteCallerPath,
  appendCallerPath,
  hasParentTraversal,
  isQualifiedCallerPath,
  windowsShellDrivePath,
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
import { windowsAppDataRoots } from "../filesystem/MsixPackageStorage.js";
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

export const ompAgentDirectory = (
  context: ClientPathContext,
): ClientPathResult => {
  const pathApi = context.platform === "win32" ? win32 : posix;
  const root = pathApi.join(context.home, context.env.PI_CONFIG_DIR || ".omp");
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

export const piAgentDirectory = ({
  home,
  platform,
  env,
}: ClientPathContext): string => {
  const paths = platform === "win32" ? win32 : posix;
  const directory = env.PI_CODING_AGENT_DIR;
  if (!directory) return paths.join(home, ".pi", "agent");
  const drivePath = windowsShellDrivePath(directory, platform);
  if (drivePath !== undefined) return drivePath.replaceAll("/", "\\");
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

const gitAncestorDirectories = (
  projectDirectory: string,
  paths: Pick<typeof posix, "dirname" | "join">,
  clientLabel: string,
): Result<readonly string[], ProjectRootLookupFailure> => {
  const directories = [projectDirectory];
  let current = projectDirectory;
  for (;;) {
    const marker = paths.join(current, ".git");
    try {
      lstatSync(marker);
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
    if (parent === current) return ok([projectDirectory]);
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

const mayHaveAmpSettings = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch (cause: unknown) {
    return !isMissingPathError(cause);
  }
};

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

export const clientProjectConfigurationPaths = (
  client: Pick<SetupClient, "name" | "format" | "openCodeUserOverridePaths"> & {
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
      ...(purpose === "discovery"
        ? []
        : [paths.join(projectDirectory, ".mcp.json")]),
      paths.join(projectDirectory, ...MASTRA_CODE_CONFIGURATION_PATH),
    ]);
  if (client.name === "copilot_cli")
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
  if (client.format === "mimo_code" && purpose === "uninstall") return ok([]);
  if (client.format === "mimo_code") {
    const ancestors = gitAncestorDirectories(
      projectDirectory,
      paths,
      "MiMo Code",
    );
    if (!ancestors.ok) return ancestors;
    return ok([
      ...ancestors.value.flatMap((directory) =>
        MIMO_CODE_CONFIGURATION_FILES.map((name) =>
          paths.join(directory, name),
        ),
      ),
      ...ancestors.value
        .toReversed()
        .flatMap((directory) =>
          MIMO_CODE_CONFIGURATION_FILES.map((name) =>
            paths.join(directory, ".mimocode", name),
          ),
        ),
      ...(client.openCodeUserOverridePaths ?? []),
    ]);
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

export const existingOpenCodeConfigPath = (
  context: ClientPathContext,
): string => {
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
    [...candidates].reverse().find((path) => {
      try {
        lstatSync(path);
        return true;
      } catch (cause: unknown) {
        return !isEnoentError(cause);
      }
    }) ??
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

const MIMO_CODE_CONFIGURATION_FILES = ["mimocode.json", "mimocode.jsonc"];

export const mimoCodeImportsClaudeMcp = (
  env: ClientPathContext["env"],
): boolean =>
  ![
    env.MIMOCODE_DISABLE_CLAUDE_CODE_MCP,
    env.MIMOCODE_DISABLE_CLAUDE_CODE,
  ].some((value) => ["true", "1"].includes(value?.toLowerCase() ?? ""));

export const mimoCodeUserOverridePaths = ({
  home,
  platform,
  env,
}: ClientPathContext): readonly string[] => [
  ...MIMO_CODE_CONFIGURATION_FILES.map((name) =>
    joinClientPath(home, platform, ".mimocode", name),
  ),
  ...(env.MIMOCODE_CONFIG_DIR === undefined || env.MIMOCODE_CONFIG_DIR === ""
    ? []
    : MIMO_CODE_CONFIGURATION_FILES.map((name) =>
        resolveForPlatformIfQualified(
          env.MIMOCODE_CONFIG_DIR ?? "",
          platform,
          name,
        ),
      )),
];

const mimoCodeConfigDirectory = (
  context: ClientPathContext,
): ClientPathResult => {
  const mimoHome = context.env.MIMOCODE_HOME;
  if (mimoHome !== undefined && mimoHome !== "") {
    const pathApi = context.platform === "win32" ? win32 : posix;
    if (!pathApi.isAbsolute(mimoHome))
      return err({
        path: mimoHome,
        message: `MIMOCODE_HOME must be an absolute path, got ${JSON.stringify(mimoHome)}. Set it to an absolute path or unset it, then rerun.`,
      });
    return ok(joinClientPath(mimoHome, context.platform, "config"));
  }
  return ok(
    joinClientPath(
      xdgConfigHomeOrDefault(context),
      context.platform,
      "mimocode",
    ),
  );
};

export const mimoCodeConfigurationPaths = (
  context: ClientPathContext,
): readonly string[] => {
  const directory = mimoCodeConfigDirectory(context);
  if (!directory.ok) return [];
  const global = ["config.json", ...MIMO_CODE_CONFIGURATION_FILES].map((name) =>
    joinClientPath(directory.value, context.platform, name),
  );
  const explicit = context.env.MIMOCODE_CONFIG;
  return [
    ...global,
    ...(explicit === undefined || explicit === ""
      ? []
      : [resolveForPlatformIfQualified(explicit, context.platform)]),
    ...mimoCodeUserOverridePaths(context),
  ];
};

export const mimoCodeLocation = (
  context: ClientPathContext,
): Result<ClientLocation, ClientPathFailure> => {
  const directory = mimoCodeConfigDirectory(context);
  if (!directory.ok) return directory;
  const explicit = context.env.MIMOCODE_CONFIG;
  const configDir = context.env.MIMOCODE_CONFIG_DIR;
  const overridden = configDir !== undefined && configDir !== "";
  const selected = overridden
    ? MIMO_CODE_CONFIGURATION_FILES.map((name) =>
        resolveForPlatformIfQualified(configDir, context.platform, name),
      )
    : explicit !== undefined && explicit !== ""
      ? [resolveForPlatformIfQualified(explicit, context.platform)]
      : ["config.json", ...MIMO_CODE_CONFIGURATION_FILES].map((name) =>
          joinClientPath(directory.value, context.platform, name),
        );
  const candidates = overridden
    ? selected
    : [...selected, ...mimoCodeUserOverridePaths(context)];
  const existing = candidates.toReversed().find((path) => {
    try {
      lstatSync(path);
      return true;
    } catch (cause: unknown) {
      return !isEnoentError(cause);
    }
  });
  return ok({
    configPath: existing ?? selected.at(-1) ?? directory.value,
    markerPath: directory.value,
  });
};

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

const ZED_FLATPAK_CONFIG = ".var/app/dev.zed.Zed/config/zed";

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

export const zedLocation = ({
  home,
  platform,
  env,
}: ClientPathContext): Result<ClientLocation, ClientPathFailure> => {
  const at = (directory: string): ClientLocation => ({
    configPath: appendCallerPath(directory, "settings.json", platform),
    markerPath: directory,
  });
  if (platform === "darwin")
    return ok(at(appendCallerPath(home, ".config/zed", platform)));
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
    return selected.ok
      ? ok(at(appendCallerPath(selected.value, "zed", platform)))
      : selected;
  }
  const native = appendCallerPath(
    absoluteXdgConfigHome({ home, env }),
    "zed",
    platform,
  );
  const sandboxed = appendCallerPath(home, ZED_FLATPAK_CONFIG, platform);
  const flatpak = clientPathPresent(sandboxed, "Zed");
  if (!flatpak.ok) return flatpak;
  if (!flatpak.value) return ok(at(native));
  const nativePresent = clientPathPresent(native, "Zed");
  if (!nativePresent.ok) return nativePresent;
  if (!nativePresent.value) return ok(at(sandboxed));
  const same = sameDirectory(native, sandboxed);
  if (!same.ok) return same;
  return same.value
    ? ok(at(native))
    : err({
        path: sandboxed,
        message: `Both ${native} and the Flatpak Zed folder ${sandboxed} exist, so REA cannot tell which Zed you use. Remove the configuration of the Zed you no longer use, then configure Zed again.`,
      });
};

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

export const MCPORTER_URL_FIELDS = [
  "baseUrl",
  "base_url",
  "url",
  "serverUrl",
  "server_url",
] as const;
export const MCPORTER_STDIO_INCOMPATIBILITIES: readonly NativeStdioIncompatibility[] =
  [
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

const expandVibeHome = (
  value: string,
  home: string,
  platform: NodeJS.Platform,
): string => {
  if (value === "~") return home;
  if (
    value.startsWith("~/") ||
    (platform === "win32" && value.startsWith("~\\"))
  )
    return appendCallerPath(home, value.slice(2), platform);
  return value;
};

const resolveVibeParentTraversal = (
  path: string,
  platform: NodeJS.Platform,
): ClientPathResult => {
  if (
    platform === "win32" ||
    HOST_PLATFORM.platform === "win32" ||
    !hasParentTraversal(path)
  )
    return ok(path);

  const isLink = (component: string): boolean => {
    try {
      return lstatSync(component).isSymbolicLink();
    } catch (cause: unknown) {
      if (isMissingPathError(cause)) return false;
      throw cause;
    }
  };
  const links = new Map<string, string | null>();
  const walk = (target: string, parent: string): string => {
    let directory = posix.isAbsolute(target) ? "/" : parent;
    for (const segment of target.split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        directory = posix.dirname(directory);
        continue;
      }
      const next = posix.join(directory, segment);
      const resolved = links.get(next);
      if (resolved === null) throw new Error(`Symlink loop at ${next}`);
      if (resolved !== undefined) {
        directory = resolved;
      } else if (isLink(next)) {
        links.set(next, null);
        directory = walk(readlinkSync(next), directory);
        links.set(next, directory);
      } else {
        directory = next;
      }
    }
    return directory;
  };
  try {
    return ok(walk(path, "/"));
  } catch (cause: unknown) {
    return err({
      path,
      message: `Could not resolve the VIBE_HOME profile directory: ${errorMessage(cause)}`,
    });
  }
};

export const vibeLocation = ({
  home,
  platform,
  env,
}: ClientPathContext): Result<ClientLocation, ClientPathFailure> => {
  const override = env.VIBE_HOME;
  const selected =
    override !== undefined && override.length > 0
      ? absoluteClientRoot(
          expandVibeHome(override, home, platform),
          "VIBE_HOME",
          "Mistral Vibe CLI",
          platform,
        )
      : ok(appendCallerPath(home, ".vibe", platform));
  if (!selected.ok) return selected;
  const directory = resolveVibeParentTraversal(selected.value, platform);
  return directory.ok
    ? ok({
        configPath: appendCallerPath(directory.value, "config.toml", platform),
        markerPath: directory.value,
      })
    : directory;
};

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

export const freebuffProfileDirectory = ({ home }: ClientPathContext): string =>
  join(home, ".config", "freebuff-desktop");

export type ClientDefinitionInput = Omit<
  ClientDefinitionBase,
  "registrationProfile"
> &
  ClientDefinitionLocation & {
    readonly registrationConnection: ClientRegistrationConnectionProfile;
  };

const kiloTableContext = (context: ClientPathContext): KiloLocationContext => ({
  root: context,
  path: (path) => {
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

export const kiloCandidatePaths = kiloPathList("configPaths");

export const kiloDiscoveryPaths = kiloPathList("discoveryPaths");
