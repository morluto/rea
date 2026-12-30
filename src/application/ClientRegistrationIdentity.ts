import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  accessSync,
  constants,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import {
  CURRENT_ENTRYPOINT_PATH,
  normalizeEntrypointPath,
} from "../process/CurrentEntrypointPath.js";
import { valid } from "semver";

import {
  javaScriptRuntime,
  type JavaScriptRuntime,
} from "../domain/runtimeVersion.js";
import {
  posixPathCandidates,
  windowsPathCandidates,
} from "../process/executableSearch.js";
import {
  absoluteCallerPath,
  appendCallerPath,
  hasParentTraversal,
} from "../filesystem/callerPath.js";
import {
  isExecutableFileSync,
  isRegularFileSync,
} from "../filesystem/regularFileProbe.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import {
  aubeShimLauncher,
  aubeShimRegistration,
  inspectAubeShim,
  type AubeShimInspection,
  type AubeShimLauncher,
  registeredAubeShim,
} from "../process/AubeBinShim.js";
import {
  msixPackagesDirectory,
  packagePrivateLauncherBlocker,
} from "../filesystem/MsixPackageStorage.js";
import {
  installedReaPackageEvidence,
  nixRegistrationLauncher,
  removedReaInstallation,
  startsSameReaBuild,
  type RemovedReaInstallation,
} from "./InstalledReaPackage.js";

type PackageRunner = "npx" | "bunx";

const environmentValue = (
  environment: Readonly<NodeJS.ProcessEnv>,
  name: string,
  platform: NodeJS.Platform,
): string | undefined => {
  if (platform !== "win32") return environment[name];
  const target = name.toLowerCase();
  const key = Object.keys(environment).findLast(
    (candidate) => candidate.toLowerCase() === target,
  );
  return key === undefined ? undefined : environment[key];
};

export const invokingPackageRunner = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): PackageRunner | undefined => {
  if (environmentValue(environment, "npm_command", platform) !== "exec")
    return undefined;
  return environmentValue(
    environment,
    "npm_config_user_agent",
    platform,
  )?.startsWith("bun/") === true
    ? "bunx"
    : "npx";
};

export const cliInvocation = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  packageSpecifier: string = PRODUCT_IDENTITY.packageName,
): string => {
  const runner = invokingPackageRunner(environment, platform);
  return runner === undefined
    ? PRODUCT_IDENTITY.cliBinary
    : `${runner} ${packageSpecifier}`;
};

export const withoutPackageRunnerIdentity = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(environment).filter(([key]) =>
      platform === "win32"
        ? key.toLowerCase() !== "npm_command"
        : key !== "npm_command",
    ),
  );

export const managedClientLauncher = (
  entrypoint: string | undefined,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): AubeShimLauncher | undefined => {
  if (
    platform === "win32" ||
    entrypoint === undefined ||
    javaScriptRuntime(process.versions).id !== "node"
  )
    return undefined;
  const roots = transientLauncherRoots(environment);
  if (
    usesTransientLauncherPath(entrypoint, roots) ||
    usesTransientLauncherPath(process.execPath, roots)
  )
    return undefined;
  const launcher = aubeShimLauncher(
    entrypoint,
    PRODUCT_IDENTITY.cliBinary,
    process.execPath,
    platform,
  );
  if (launcher === undefined || usesTransientLauncherPath(launcher.shim, roots))
    return undefined;
  const fallbackRuntime = registrationRuntimePath(
    process.execPath,
    "node",
    environment,
    platform,
    launcher.siblingRuntime,
  );
  return fallbackRuntime === undefined
    ? undefined
    : { shim: launcher.shim, fallbackRuntime, wrapper: launcher.wrapper };
};

export const defaultClientRegistrationBlocker = (
  command: readonly string[],
  platform: NodeJS.Platform,
  home: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): string | undefined => {
  if (command.length === 0)
    return "REA could not determine persistent paths for the current runtime and REA entrypoint. Run the installed REA CLI from outside the session directory, then retry.";
  if (platform === "win32")
    return packagePrivateLauncherBlocker(
      command,
      msixPackagesDirectory(home, environment),
    );
  return undefined;
};

export const currentClientRegistrationCommand = (
  selection: {
    readonly platform?: NodeJS.Platform;
    readonly entrypointPath?: string | undefined;
    readonly environment?: Readonly<NodeJS.ProcessEnv>;
  } = {},
): readonly string[] => {
  const platform = selection.platform ?? HOST_PLATFORM.platform;
  const environment = selection.environment ?? process.env;
  const entrypointPath = Object.hasOwn(selection, "entrypointPath")
    ? selection.entrypointPath
    : CURRENT_ENTRYPOINT_PATH;
  if (entrypointPath === undefined || entrypointPath.length === 0) return [];
  const managed = managedClientLauncher(entrypointPath, environment, platform);
  if (managed !== undefined) return aubeShimRegistration(managed);
  const runtime = registrationRuntimePath(
    process.execPath,
    javaScriptRuntime(process.versions).id,
    environment,
    platform,
  );
  const script = registrationEntrypointPath(
    entrypointPath,
    environment,
    platform,
  );
  if (runtime === undefined || script === undefined) return [];
  const nix = nixRegistrationLauncher(script, process.execPath, platform);
  if (nix?.kind === "profile") return [nix.path, "mcp"];
  if (nix?.kind === "result") return [process.execPath, nix.path, "mcp"];
  return [runtime, script, "mcp"];
};

const commandFileName = (path: string): string =>
  (path.split(/[/\\]/u).at(-1) ?? path).toLowerCase();

const unwrapCmdCommand = (command: readonly string[]): readonly string[] => {
  const executable = command[0];
  if (executable === undefined) return command;
  const name = commandFileName(executable);
  if (name !== "cmd" && name !== "cmd.exe") return command;
  if (command[1]?.toLowerCase() === "/c") return command.slice(2);
  if (command[1]?.toLowerCase() === "/d" && command[2]?.toLowerCase() === "/c")
    return command.slice(3);
  return [];
};

const NPM_CMD_SHIM_BYTES = 64 * 1024;

const readBoundedRegularFile = (
  path: string,
  maximumBytes: number,
): string | undefined => {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size === 0 || stat.size > maximumBytes)
      return undefined;
    const contents = readFileSync(path, {
      flag: constants.O_RDONLY | constants.O_NONBLOCK,
    });
    return contents.length <= maximumBytes
      ? contents.toString("utf8")
      : undefined;
  } catch {
    return undefined;
  }
};

const NPM_CMD_SHIM_PREAMBLE_LINES: readonly RegExp[] = [
  /^@echo off$/iu,
  /^goto start$/iu,
  /^:find_dp0$/iu,
  /^set dp0=%~dp0$/iu,
  /^exit \/b$/iu,
  /^:start$/iu,
  /^setlocal$/iu,
  /^call :find_dp0$/iu,
  /^if exist "%dp0%[\\/]node\.exe" \($/iu,
  /^set "_prog=%dp0%[\\/]node\.exe"$/iu,
  /^\) else \($/iu,
  /^set "_prog=node"$/iu,
];

const NPM_CMD_SHIM_LAUNCH =
  /^endLocal & (?:goto #_undefined_# 2>NUL \|\| title %COMSPEC% & )?(set PATHEXT=%PATHEXT:;\.JS;=;% & )?"%_prog%"\s+"%dp0%([\\/][^"%!]+)"\s+%\*$/iu;

const windowsReaCmdScript = (cmdPath: string): string | undefined => {
  if (commandFileName(cmdPath) !== `${PRODUCT_IDENTITY.cliBinary}.cmd`)
    return undefined;
  if (/[\r\n"&|<>^%!]/u.test(cmdPath)) return undefined;
  const text = readBoundedRegularFile(cmdPath, NPM_CMD_SHIM_BYTES);
  if (text === undefined) return undefined;
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const legacy = lines.length === NPM_CMD_SHIM_PREAMBLE_LINES.length + 3;
  if (!legacy && lines.length !== NPM_CMD_SHIM_PREAMBLE_LINES.length + 2)
    return undefined;
  for (let index = 0; index < NPM_CMD_SHIM_PREAMBLE_LINES.length; index++) {
    if (!NPM_CMD_SHIM_PREAMBLE_LINES[index]!.test(lines[index]!))
      return undefined;
  }
  if (lines.at(-2) !== ")") return undefined;
  if (legacy && !/^set pathext=%pathext:;\.js;=;%$/iu.test(lines.at(-3)!))
    return undefined;
  const match = NPM_CMD_SHIM_LAUNCH.exec(lines[lines.length - 1]!);
  if (match === null || (match[1] === undefined) !== legacy) return undefined;
  const relative = match[2]!.replace(/^[\\/]/u, "");
  const rawParts = relative.split(/[/\\]/u);
  if (rawParts.slice(1).includes("..")) return undefined;
  const joined =
    HOST_PLATFORM.platform === "win32"
      ? win32.join(win32.dirname(cmdPath), relative.replace(/\//gu, "\\"))
      : posix.join(posix.dirname(cmdPath), relative.replace(/\\/gu, "/"));
  const joinedParts = joined.split(/[/\\]/u).map((part) => part.toLowerCase());
  const modules = joinedParts.lastIndexOf("node_modules");
  if (
    modules < 0 ||
    joinedParts[modules + 1] !== PRODUCT_IDENTITY.packageName.toLowerCase() ||
    joinedParts.length <= modules + 2
  )
    return undefined;
  return joined;
};

const resolveBareCliOnPath = (
  name: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): string | "unknown" | undefined => {
  if (HOST_PLATFORM.platform === "win32") {
    const search = windowsPathCandidates(name, environment, {
      allowBatch: true,
      cwd: "C:\\",
    });
    if (!search.ok) return "unknown";
    for (const candidate of search.value) {
      if (candidate.relativeEntry) return "unknown";
      if (!isRegularFileSync(candidate.path)) continue;
      return candidate.path;
    }
    return undefined;
  }
  for (const candidate of posixPathCandidates(name, environment.PATH ?? "", {
    relativeEntries: "resolve",
    unreadableWorkingDirectory: "as-written",
  })) {
    if (candidate.relativeEntry) return "unknown";
    if (!isExecutableFileSync(candidate.path)) continue;
    return candidate.path;
  }
  return undefined;
};

const launcherBelongsToProduct = (launcher: string): boolean => {
  let resolved = launcher;
  try {
    resolved = realpathSync.native(launcher);
  } catch {
    // Keep the spelled path when realpath cannot prove the leaf.
  }
  let directory = dirname(resolved);
  for (let depth = 0; depth < 8; depth++) {
    try {
      const name = (
        JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
          name?: unknown;
        }
      ).name;
      if (typeof name === "string")
        return name === PRODUCT_IDENTITY.packageName;
    } catch {
      // Climb until a package.json is readable or the root is reached.
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return false;
};

const bareCliLaunchTarget = (resolved: string): string | undefined => {
  if (commandFileName(resolved) === `${PRODUCT_IDENTITY.cliBinary}.cmd`)
    return windowsReaCmdScript(resolved);
  return resolved;
};

const clientRegistrationPackageReference = (
  command: readonly string[],
): string | undefined => {
  const arguments_ = unwrapCmdCommand(command);
  if (
    arguments_.length === 4 &&
    arguments_[0] === "npx" &&
    arguments_[1] === "-y" &&
    arguments_[3] === "mcp"
  )
    return arguments_[2];
  if (
    arguments_.length === 3 &&
    arguments_[0] === "bunx" &&
    arguments_[2] === "mcp"
  )
    return arguments_[1];
  return undefined;
};

export type ClientRegistrationCommandIdentity = "owned" | "foreign" | "unknown";

const entrypointIdentity = (
  candidate: string,
  current: string,
): ClientRegistrationCommandIdentity => {
  if (!isAbsolute(candidate) || !isAbsolute(current)) return "unknown";
  if (candidate === current) return "owned";
  if (
    HOST_PLATFORM.platform !== "win32" &&
    javaScriptRuntime(process.versions).id === "bun" &&
    [candidate, current].some(hasParentTraversal)
  )
    return "unknown";
  try {
    return realpathSync.native(candidate) === realpathSync.native(current)
      ? "owned"
      : "foreign";
  } catch {
    return "unknown";
  }
};

type EntrypointOwnership = Pick<
  ClientRegistrationCommandFacts,
  "identity" | "installation"
>;

const entrypointOwnership = (
  identity: ClientRegistrationCommandIdentity,
  candidate: string,
): EntrypointOwnership => {
  if (identity === "owned") return { identity, installation: "current" };
  if (identity !== "foreign") return { identity };
  const evidence = installedReaPackageEvidence(candidate);
  if (evidence === "verified")
    return { identity: "owned", installation: "other" };
  return evidence === "unknown" ? { identity: "unknown" } : { identity };
};

const runtimeScriptOwnership = (
  script: string,
  currentCommandPath: string,
): EntrypointOwnership => {
  const ownership = entrypointOwnership(
    entrypointIdentity(script, currentCommandPath),
    script,
  );
  return ownership.installation === "other" &&
    startsSameReaBuild(script, currentCommandPath)
    ? { ...ownership, installation: "same_build" }
    : ownership;
};

const otherRuntimeScriptOwnership = (
  script: string,
  currentCommandPath: string,
): EntrypointOwnership => {
  const current = [...new Set([script, resolve(script)])].map(
    (spelling) => entrypointIdentity(spelling, currentCommandPath) === "owned",
  );
  if (current.every(Boolean))
    return { identity: "owned", installation: "other" };
  if (current.some(Boolean)) return { identity: "unknown" };
  return entrypointOwnership("foreign", script);
};

const aubeShimOwnership = (
  shim: AubeShimInspection | undefined,
  currentCommandPath: string | undefined,
): EntrypointOwnership | undefined => {
  if (
    shim === undefined ||
    currentCommandPath === undefined ||
    currentCommandPath.length === 0
  )
    return undefined;
  if (shim.runtime === "current")
    return entrypointOwnership(
      entrypointIdentity(shim.target, currentCommandPath),
      shim.target,
    );
  const ownership = otherRuntimeScriptOwnership(
    shim.target,
    currentCommandPath,
  );
  return ownership.identity === "foreign" ? undefined : ownership;
};

const directEntrypointIdentity = (
  candidate: string,
  current: string,
): ClientRegistrationCommandIdentity => {
  const nativeIdentity = entrypointIdentity(candidate, current);
  const scriptPath = normalizeEntrypointPath(candidate, "node");
  if (scriptPath === candidate) return nativeIdentity;
  return scriptPath !== undefined &&
    entrypointIdentity(scriptPath, current) === nativeIdentity
    ? nativeIdentity
    : "unknown";
};

const sameFileExecutableAlias = (
  selected: string,
  name: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  identify: typeof entrypointIdentity,
  excludedPath?: string,
): string | undefined => {
  const roots = transientLauncherRoots(environment);
  const excluded = (path: string) =>
    launcherPathWalksThrough(
      path,
      (hop) => hop === excludedPath || transientLauncherPath(hop, roots),
    );
  let fallback = selected;
  if (excluded(selected)) {
    try {
      fallback = realpathSync.native(selected);
      if (excluded(fallback) || identify(fallback, selected) !== "owned")
        return undefined;
    } catch {
      return undefined;
    }
  }
  for (const { path: candidate } of posixPathCandidates(
    name,
    environment.PATH ?? "",
    { relativeEntries: "skip" },
  )) {
    if (identify(candidate, selected) !== "owned") continue;
    if (excluded(candidate)) continue;
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // An unexecutable alias cannot launch the selected program.
    }
  }
  return fallback;
};

const launcherPathWalksThrough = (
  path: string,
  matches: (hop: string) => boolean,
): boolean => {
  if (!posix.isAbsolute(path)) return false;
  const activeLinks = new Set<string>();
  const matched = Symbol("matched");
  const walk = (
    target: string,
    directory: string,
  ): string | typeof matched | undefined => {
    const absolute = posix.isAbsolute(target);
    const spelled = absolute
      ? target
      : appendCallerPath(directory, target, "linux");
    if (matches(spelled)) return matched;
    let current = absolute ? "/" : directory;
    for (const component of target.split("/")) {
      if (component === "" || component === ".") continue;
      if (component === "..") {
        current = posix.dirname(current);
        continue;
      }
      const next = posix.join(current, component);
      if (matches(next)) return matched;
      if (!lstatSync(next).isSymbolicLink()) {
        current = next;
        continue;
      }
      if (activeLinks.has(next)) return undefined;
      activeLinks.add(next);
      const destination = walk(readlinkSync(next), current);
      activeLinks.delete(next);
      if (typeof destination !== "string") return destination;
      current = destination;
    }
    return current;
  };
  try {
    return walk(path, "/") === matched;
  } catch {
    return false;
  }
};

const usesTransientLauncherPath = (
  path: string,
  roots: readonly string[],
): boolean =>
  launcherPathWalksThrough(path, (hop) => transientLauncherPath(hop, roots));

const transientLauncherRoots = (
  environment: Readonly<NodeJS.ProcessEnv>,
): readonly string[] => {
  const { FNM_MULTISHELL_PATH, XDG_RUNTIME_DIR } = environment;
  const roots = [FNM_MULTISHELL_PATH, XDG_RUNTIME_DIR];
  if (XDG_RUNTIME_DIR !== undefined && posix.isAbsolute(XDG_RUNTIME_DIR)) {
    try {
      roots.push(realpathSync.native(XDG_RUNTIME_DIR));
    } catch {
      // Its spelling is still useful when the runtime directory is already gone.
    }
  }
  return roots.flatMap((root) => {
    if (root === undefined || !posix.isAbsolute(root)) return [];
    const directory = absoluteCallerPath(root, { platform: "linux" }).replace(
      /\/$/u,
      "",
    );
    return directory === "" ? [] : [directory];
  });
};

const WINDOWS_SESSION_PATH =
  /(?:^|[\\/])fnm_multishells[\\/]\d+_\d+(?:_\d{10})?(?:[\\/]|$)/iu;

const persistentWindowsPath = (path: string): string | undefined => {
  if (!WINDOWS_SESSION_PATH.test(path)) return path;
  try {
    const target = realpathSync.native(path);
    return WINDOWS_SESSION_PATH.test(target) ? undefined : target;
  } catch {
    return undefined;
  }
};

const transientLauncherPath = (
  path: string,
  roots: readonly string[],
): boolean => {
  const absolute = absoluteCallerPath(path, { platform: "linux" });
  if (/(?:^|\/)fnm_multishells\/\d+_\d+(?:\/|$)/u.test(absolute)) return true;
  return roots.some(
    (directory) =>
      absolute === directory || absolute.startsWith(`${directory}/`),
  );
};

export const transientClientLauncherPaths = (
  command: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): readonly string[] => {
  const shim = registeredAubeShim(command);
  const paths =
    shim !== undefined
      ? [shim.shim, shim.fallbackRuntime]
      : command.length === 3 && command[2] === "mcp"
        ? command.slice(0, 2)
        : [];
  if (platform === "win32")
    return paths.filter((path) => WINDOWS_SESSION_PATH.test(path));
  if (paths.length === 0) return [];
  const roots = transientLauncherRoots(environment);
  return paths.filter((path) => usesTransientLauncherPath(path, roots));
};

const registrationEntrypointPath = (
  entrypoint: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): string | undefined => {
  if (platform === "win32") return persistentWindowsPath(entrypoint);
  const alias = sameFileExecutableAlias(
    entrypoint,
    PRODUCT_IDENTITY.cliBinary,
    environment,
    directEntrypointIdentity,
  );
  if (
    alias !== undefined &&
    alias !== entrypoint &&
    (nixRegistrationLauncher(entrypoint, process.execPath, platform)?.kind ===
      "profile" ||
      nixRegistrationLauncher(alias, process.execPath, platform)?.kind ===
        "profile") &&
    !usesTransientLauncherPath(entrypoint, transientLauncherRoots(environment))
  )
    return entrypoint;
  return alias;
};

export const registrationRuntimePath = (
  executable: string,
  runtime: JavaScriptRuntime["id"],
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  excludedPath?: string,
): string | undefined =>
  platform === "win32"
    ? persistentWindowsPath(executable)
    : sameFileExecutableAlias(
        executable,
        runtime,
        environment,
        entrypointIdentity,
        excludedPath,
      );

export const selectedNixProfile = (
  entrypointPath: string | undefined,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): string | undefined => {
  if (
    nixRegistrationLauncher(entrypointPath, process.execPath, platform)
      ?.kind !== "profile"
  )
    return undefined;
  const selected = currentClientRegistrationCommand({
    entrypointPath,
    environment,
    platform,
  });
  return selected.length === 2 ? selected[0] : undefined;
};

export const matchesNixProfile = (
  prior: ClientRegistrationCommandFacts,
  selected: string | undefined,
): boolean =>
  selected === undefined ||
  prior.launch !== "nix_profile" ||
  (prior.entrypoint !== undefined &&
    dirname(prior.entrypoint) === dirname(selected));

export const equivalentClientRegistrationCommands = (
  previous: readonly string[],
  requested: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): boolean => {
  if (transientClientLauncherPaths(previous, environment, platform).length > 0)
    return false;
  if (
    previous.length === requested.length &&
    previous.every((value, index) => value === requested[index])
  )
    return true;
  const requestedFacts = inspectClientRegistrationCommand(requested, undefined);
  const current = requestedFacts.entrypoint;
  if (current === undefined) return false;
  const prior = inspectClientRegistrationCommand(previous, current);
  const keepProfile =
    platform === "linux" &&
    prior.launch === "nix_profile" &&
    requestedFacts.launch === "runtime_script" &&
    requestedFacts.removedInstallation === undefined;
  return (
    prior.entrypoint !== undefined &&
    prior.identity === "owned" &&
    prior.installation === "current" &&
    matchesNixProfile(
      prior,
      requestedFacts.launch === "nix_profile" ? current : undefined,
    ) &&
    (prior.launch === requestedFacts.launch || keepProfile) &&
    (prior.launch !== "managed_shim" || prior.independentFallback === true)
  );
};

export interface ClientRegistrationCommandFacts {
  readonly identity: ClientRegistrationCommandIdentity;
  readonly launch:
    | "runtime_script"
    | "managed_shim"
    | "nix_profile"
    | "nix_result"
    | "direct"
    | "package_runner"
    | "unknown";
  readonly entrypoint: string | undefined;
  readonly installation?: "current" | "same_build" | "other";
  readonly removedInstallation?: RemovedReaInstallation;
  readonly independentFallback?: boolean;
  readonly package:
    | {
        readonly reference: string;
        readonly exactVersion: string | undefined;
      }
    | undefined;
}

export interface ClientRegistrationCommandLookup {
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly unresolvedPath?: boolean;
}

export const inspectClientRegistrationCommand = (
  command: readonly string[],
  currentCommandPath: string | undefined,
  lookup: ClientRegistrationCommandLookup = {},
): ClientRegistrationCommandFacts => {
  const reference = clientRegistrationPackageReference(command);
  if (reference !== undefined) {
    const prefix = `${PRODUCT_IDENTITY.packageName}@`;
    const version = reference.startsWith(prefix)
      ? reference.slice(prefix.length)
      : undefined;
    const normalized = version === undefined ? null : valid(version);
    const owned =
      reference === PRODUCT_IDENTITY.packageName ||
      reference === PRODUCT_IDENTITY.packageSpecifier ||
      reference === PRODUCT_IDENTITY.registrationPackageSpecifier ||
      normalized !== null;
    return {
      identity: owned ? "owned" : "foreign",
      launch: "package_runner",
      entrypoint: undefined,
      package: {
        reference,
        exactVersion: normalized === version ? version : undefined,
      },
    };
  }
  return inspectDirectRegistrationCommand(command, currentCommandPath, lookup);
};

export const classifyClientRegistrationCommand = (
  command: readonly string[],
  currentCommandPath: string | undefined,
  lookup: ClientRegistrationCommandLookup = {},
): ClientRegistrationCommandIdentity =>
  inspectClientRegistrationCommand(command, currentCommandPath, lookup)
    .identity;

const inspectManagedShimCommand = (
  managed: NonNullable<ReturnType<typeof registeredAubeShim>>,
  currentCommandPath: string | undefined,
): ClientRegistrationCommandFacts => {
  const shim =
    HOST_PLATFORM.platform === "win32"
      ? undefined
      : inspectAubeShim(managed.shim, process.execPath, managed);
  return {
    launch: "managed_shim",
    ...(aubeShimOwnership(shim, currentCommandPath) ?? { identity: "unknown" }),
    entrypoint: shim?.target,
    independentFallback:
      shim?.runtime === "current" &&
      shim.durableWrapper &&
      entrypointIdentity(managed.fallbackRuntime, process.execPath) ===
        "owned" &&
      !launcherPathWalksThrough(
        managed.fallbackRuntime,
        (hop) => hop === shim.siblingRuntime,
      ),
    package: undefined,
  };
};

const unresolvedRegistrationCommand = (
  launch: "runtime_script" | "direct",
): ClientRegistrationCommandFacts => ({
  identity: "unknown",
  launch,
  entrypoint: undefined,
  package: undefined,
});

const inspectDirectRegistrationCommand = (
  command: readonly string[],
  currentCommandPath: string | undefined,
  lookup: ClientRegistrationCommandLookup,
): ClientRegistrationCommandFacts => {
  const currentPathAvailable =
    currentCommandPath !== undefined && currentCommandPath.length > 0;
  const managed = registeredAubeShim(command);
  if (managed !== undefined)
    return inspectManagedShimCommand(managed, currentCommandPath);
  if (command.length === 3 && command[2] === "mcp") {
    const interpreter = command[0] ?? "";
    const entrypoint = command[1] ?? "";
    if (!isAbsolute(interpreter) || !isAbsolute(entrypoint))
      return unresolvedRegistrationCommand("runtime_script");
    const removedInstallation = removedReaInstallation(
      interpreter,
      entrypoint,
      HOST_PLATFORM.platform,
    );
    if (removedInstallation !== undefined)
      return {
        identity: "owned",
        installation: "other",
        removedInstallation,
        launch: "runtime_script",
        entrypoint,
        package: undefined,
      };
    const interpreterIdentity = entrypointIdentity(
      interpreter,
      process.execPath,
    );
    if (interpreterIdentity !== "owned") {
      if (!currentPathAvailable)
        return unresolvedRegistrationCommand("runtime_script");
      if (interpreterIdentity === "foreign")
        return {
          ...otherRuntimeScriptOwnership(entrypoint, currentCommandPath),
          launch: "runtime_script",
          entrypoint: undefined,
          package: undefined,
        };
      const runtimeName = commandFileName(interpreter);
      if (
        (runtimeName === "node" ||
          runtimeName === "node.exe" ||
          runtimeName === "bun" ||
          runtimeName === "bun.exe") &&
        installedReaPackageEvidence(entrypoint) === "verified"
      )
        return {
          identity: "owned",
          installation: "other",
          launch: "runtime_script",
          entrypoint: undefined,
          package: undefined,
        };
      return unresolvedRegistrationCommand("runtime_script");
    }
    const selectedEntrypoint = normalizeEntrypointPath(entrypoint);
    return {
      launch:
        nixRegistrationLauncher(
          entrypoint,
          process.execPath,
          HOST_PLATFORM.platform,
        )?.kind === "result"
          ? "nix_result"
          : "runtime_script",
      ...(selectedEntrypoint === undefined || !currentPathAvailable
        ? { identity: "unknown" }
        : runtimeScriptOwnership(selectedEntrypoint, currentCommandPath)),
      entrypoint: selectedEntrypoint,
      package: undefined,
    };
  }
  if (command.length === 2 && command[1] === "mcp") {
    const executable = command[0] ?? "";
    if (executable === PRODUCT_IDENTITY.cliBinary) {
      if (lookup.unresolvedPath === true)
        return unresolvedRegistrationCommand("direct");
      const resolved = resolveBareCliOnPath(
        executable,
        lookup.environment ?? process.env,
      );
      if (resolved === undefined || resolved === "unknown")
        return unresolvedRegistrationCommand("direct");
      const target = bareCliLaunchTarget(resolved);
      if (target === undefined) return unresolvedRegistrationCommand("direct");
      const pathIdentity = currentPathAvailable
        ? directEntrypointIdentity(target, currentCommandPath)
        : "unknown";
      return {
        launch: "direct",
        identity:
          pathIdentity === "owned" || launcherBelongsToProduct(target)
            ? "owned"
            : pathIdentity,
        entrypoint: target,
        package: undefined,
      };
    }
    const shim =
      HOST_PLATFORM.platform !== "win32" &&
      javaScriptRuntime(process.versions).id === "node"
        ? inspectAubeShim(executable, process.execPath)
        : undefined;
    const ownership = aubeShimOwnership(shim, currentCommandPath);
    if (shim?.runtime === "current" || ownership !== undefined)
      return {
        launch: "direct",
        ...(ownership ?? { identity: "unknown" }),
        entrypoint: shim?.target,
        package: undefined,
      };
    if (isAbsolute(executable)) {
      if (commandFileName(executable) === `${PRODUCT_IDENTITY.cliBinary}.cmd`) {
        const cmdScript = windowsReaCmdScript(executable);
        if (cmdScript === undefined)
          return unresolvedRegistrationCommand("direct");
        return {
          launch: "direct",
          ...(currentPathAvailable
            ? entrypointOwnership(
                entrypointIdentity(cmdScript, currentCommandPath),
                cmdScript,
              )
            : { identity: "unknown" }),
          entrypoint: cmdScript,
          package: undefined,
        };
      }
      return {
        launch:
          nixRegistrationLauncher(
            executable,
            process.execPath,
            HOST_PLATFORM.platform,
          )?.kind === "profile"
            ? "nix_profile"
            : "direct",
        ...(currentPathAvailable
          ? entrypointOwnership(
              directEntrypointIdentity(executable, currentCommandPath),
              executable,
            )
          : { identity: "unknown" }),
        entrypoint: executable,
        package: undefined,
      };
    }
    if (/[./\\]/u.test(executable))
      return unresolvedRegistrationCommand("direct");
  }
  return {
    identity: "foreign",
    launch: "unknown",
    entrypoint: undefined,
    package: undefined,
  };
};
