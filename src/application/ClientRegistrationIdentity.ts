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
import { isAbsolute, posix, resolve, win32 } from "node:path";
import {
  CURRENT_ENTRYPOINT_PATH,
  normalizeEntrypointPath,
} from "../process/CurrentEntrypointPath.js";
import { valid } from "semver";

import {
  javaScriptRuntime,
  type JavaScriptRuntime,
} from "../domain/runtimeVersion.js";
import { posixPathCandidates } from "../process/executableSearch.js";
import {
  absoluteCallerPath,
  appendCallerPath,
  hasParentTraversal,
} from "../filesystem/callerPath.js";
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
} from "./MsixPackageStorage.js";
import { installedReaPackageEvidence } from "./InstalledReaPackage.js";

/** Package runners recognized for invocation guidance and legacy registrations. */
type PackageRunner = "npx" | "bunx";

/** Read one variable; Windows variable names are case-insensitive. */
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

/** Identify the package runner that launched this process, if any. */
export const invokingPackageRunner = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): PackageRunner | undefined => {
  if (environmentValue(environment, "npm_command", platform) !== "exec")
    return undefined;
  // `bunx` and `bun x` also report npm_command=exec, with a bun user agent.
  return environmentValue(
    environment,
    "npm_config_user_agent",
    platform,
  )?.startsWith("bun/") === true
    ? "bunx"
    : "npx";
};

/** Copy an environment without the variable that marks a package-runner launch. */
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

/** A supported managed shim owns both the script and interpreter. */
export const managedClientLauncher = (
  entrypoint: string | undefined,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  runtimePath: string = process.execPath,
): AubeShimLauncher | undefined => {
  if (
    platform === "win32" ||
    entrypoint === undefined ||
    javaScriptRuntime(process.versions).id !== "node"
  )
    return undefined;
  const roots = transientLauncherRoots(environment);
  // The running Node may itself be versioned. A durable alias is decided below,
  // so rejecting that runtime here would skip a still-valid mise shim.
  if (usesTransientLauncherPath(entrypoint, roots)) return undefined;
  const launcher = aubeShimLauncher(
    entrypoint,
    PRODUCT_IDENTITY.cliBinary,
    runtimePath,
  );
  if (
    launcher === undefined ||
    usesTransientLauncherPath(launcher.shim, roots) ||
    versionedLauncherPath(launcher.shim, platform, environment)
  )
    return undefined;
  // A fallback that walks through the sibling fails when the sibling disappears.
  const fallbackRuntime = registrationRuntimePath(
    runtimePath,
    "node",
    environment,
    platform,
    launcher.siblingRuntime,
  );
  return fallbackRuntime === undefined
    ? undefined
    : { shim: launcher.shim, fallbackRuntime };
};

/** Restrictions on the automatically selected launcher shared by setup and mcp add. */
export const defaultClientRegistrationBlocker = (
  command: readonly string[],
  platform: NodeJS.Platform,
  home: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): string | undefined => {
  if (command.length === 0)
    return "REA could not determine persistent paths for the current runtime and REA entrypoint. Install Node and REA from a durable location, or add stable aliases on PATH, then retry. Leaving a version-manager session directory does not move a package cache or a versioned install.";
  if (platform === "win32")
    return packagePrivateLauncherBlocker(
      command,
      msixPackagesDirectory(home, environment),
    );
  return undefined;
};

/** Bind the selected REA entrypoint to the runtime already executing setup. */
export const currentClientRegistrationCommand = (
  selection: {
    readonly platform?: NodeJS.Platform;
    readonly entrypointPath?: string | undefined;
    readonly environment?: Readonly<NodeJS.ProcessEnv>;
  } = {},
): readonly string[] => {
  // The registration names this process's runtime, so it defaults to this host.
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
  return runtime === undefined || script === undefined
    ? []
    : [runtime, script, "mcp"];
};

/** Command spelling may be path-qualified; Windows and POSIX separators both appear in fixtures. */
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

/**
 * npm's cmd-shim is a short generated batch file. Larger files are not that
 * format; refuse them before allocating their contents for ownership.
 */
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

/**
 * Exact non-empty preamble lines emitted by npm's `cmd-shim` for a Node CLI
 * entrypoint (`#!/usr/bin/env node` with no extra shebang arguments).
 */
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

/**
 * Recover the script an npm Windows `rea.cmd` shim launches. Ownership matches
 * only the generated npm `cmd-shim` wrapper verbatim so customized, commented,
 * or variable-overridden batch files stay unknown.
 */
const windowsReaCmdScript = (cmdPath: string): string | undefined => {
  if (commandFileName(cmdPath) !== `${PRODUCT_IDENTITY.cliBinary}.cmd`)
    return undefined;
  // cmd-shim expands this directory in an unquoted SET before launching Node.
  // Operators and expansion characters can change that preamble's meaning.
  if (/[\r\n"&|<>^%!]/u.test(cmdPath)) return undefined;
  const text = readBoundedRegularFile(cmdPath, NPM_CMD_SHIM_BYTES);
  if (text === undefined) return undefined;
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  // cmd-shim 9 moves PATHEXT from the ELSE block to the final launch line.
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
  // Host path rules: Windows keeps UNC `//server/share` roots; fixtures on
  // POSIX keep their own separators.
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

/** Preserve the package argument from a supported package-runner command. */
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

/** Check that one parsed command points to REA's MCP entry point. */
export type ClientRegistrationCommandIdentity = "owned" | "foreign" | "unknown";

/** Compare entrypoint paths without turning failed resolution into a foreign identity. */
const entrypointIdentity = (
  candidate: string,
  current: string,
): ClientRegistrationCommandIdentity => {
  if (!isAbsolute(candidate) || !isAbsolute(current)) return "unknown";
  if (candidate === current) return "owned";
  // Bun's realpath can normalize parent segments differently from its launcher.
  // Without matching traversal semantics it cannot prove ownership of an alias.
  // The comparison resolves paths on this host's filesystem.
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

/** Ownership of an absolute REA entry and which installation it selects. */
type EntrypointOwnership = Pick<
  ClientRegistrationCommandFacts,
  "identity" | "installation"
>;

/**
 * Another installed REA package still owns the registration, so setup can
 * refresh it; it does not select this installation. Unresolved package
 * evidence leaves ownership unknown.
 */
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

/**
 * A launcher under another runtime never selects this installation, but its
 * script may still be this installation's or another installed REA package's.
 * That runtime may follow Node's lexical `..` or native traversal, so both
 * spellings must select the current script.
 */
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

/**
 * A shim that starts another runtime cannot select this installation, but its
 * target may still be this installation's script or another installed REA
 * package. Undefined proves nothing.
 */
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

/** A direct launcher may be a native executable or a Node shebang script. */
const directEntrypointIdentity = (
  candidate: string,
  current: string,
): ClientRegistrationCommandIdentity => {
  const nativeIdentity = entrypointIdentity(candidate, current);
  const scriptPath = normalizeEntrypointPath(candidate, "node");
  if (scriptPath === candidate) return nativeIdentity;
  // A shebang can pass the original spelling to Node, which selects its script
  // lexically. Without executing the launcher, divergent interpretations are unknown.
  return scriptPath !== undefined &&
    entrypointIdentity(scriptPath, current) === nativeIdentity
    ? nativeIdentity
    : "unknown";
};

/** Preserve a manager-owned executable alias only when it selects the same file. */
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
  const versioned = (path: string) =>
    versionedLauncherPath(path, "linux", environment);
  let fallback: string | undefined = selected;
  if (excluded(selected) || versioned(selected)) {
    try {
      fallback = realpathSync.native(selected);
      if (
        excluded(fallback) ||
        versioned(fallback) ||
        identify(fallback, selected) !== "owned"
      )
        fallback = undefined;
    } catch {
      fallback = undefined;
    }
  }
  for (const { path: candidate } of posixPathCandidates(
    name,
    environment.PATH ?? "",
    { relativeEntries: "skip" },
  )) {
    if (identify(candidate, selected) !== "owned") continue;
    if (excluded(candidate) || versioned(candidate)) continue;
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // An unexecutable alias cannot launch the selected program.
    }
  }
  return fallback;
};

/** Follow directory and file links in POSIX order before realpath erases the hops. */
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
    // Missing evidence cannot prove that a path goes through the matched hop.
    // Ownership and launch readiness are checked independently.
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
  // fnm's session directory is itself a link to the installed version.
  return roots.flatMap((root) => {
    if (root === undefined || !posix.isAbsolute(root)) return [];
    const directory = absoluteCallerPath(root, { platform: "linux" }).replace(
      /\/$/u,
      "",
    );
    return directory === "" ? [] : [directory];
  });
};

/** A fnm session path can outlive its shell environment but still be transient. */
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

/**
 * A spelling under a version manager or package cache. The check is lexical:
 * a same-file alias whose own path stays outside the root remains durable
 * even when its target is inside one.
 */
const versionedCacheSegment = (
  segment: string,
  next: string,
  third: string,
  same: (segment: string, expected: string) => boolean,
): boolean =>
  same(segment, "_npx") ||
  ((same(segment, "pnpm") || same(segment, "pnpm-cache")) &&
    same(next, "dlx")) ||
  (same(segment, ".bun") && same(next, "install") && same(third, "cache")) ||
  (same(segment, "node_modules") && same(next, ".mise") && third !== "");

/** Bunx keeps executable packages in these cache trees, including scoped names. */
const bunxExecutionCacheSegment = (
  segments: readonly string[],
  index: number,
  platform: NodeJS.Platform,
  same: SegmentEquals,
): boolean => {
  const segment = segments[index] ?? "";
  const marker = platform === "win32" ? segment.toLowerCase() : segment;
  const legacy = /^bunx-\d+-(.+)$/u.exec(marker);
  let packageName = legacy?.[1];
  let next = index + 1;
  if (packageName === undefined) {
    if (!/^\.bunx-\d+$/u.test(marker)) return false;
    packageName = segments[next] ?? "";
    next += 1;
  }
  if (packageName.startsWith("@")) {
    if (packageName.length === 1 || packageName.includes("@", 1)) return false;
    packageName = segments[next] ?? "";
    next += 1;
  }
  const selector = packageName.indexOf("@");
  return (
    selector > 0 &&
    selector < packageName.length - 1 &&
    same(segments[next] ?? "", "node_modules") &&
    (segments[next + 1] ?? "") !== ""
  );
};

const versionedPosixPackageSegment = (
  segments: readonly string[],
  index: number,
  platform: NodeJS.Platform,
): boolean => {
  if (platform === "win32" || index !== 0) return false;
  const segment = segments[0] ?? "";
  const next = segments[1] ?? "";
  const third = segments[2] ?? "";
  return (
    (segment === "nix" && next === "store" && third !== "") ||
    (segment === "snap" &&
      next !== "" &&
      next !== "bin" &&
      /^\d+$/u.test(third))
  );
};

type SegmentEquals = (segment: string, expected: string) => boolean;

const segmentEquals =
  (platform: NodeJS.Platform): SegmentEquals =>
  (segment, expected) =>
    platform === "win32"
      ? segment.toLowerCase() === expected.toLowerCase()
      : segment === expected;

const normalizedPathSegments = (
  path: string,
  platform: NodeJS.Platform,
): readonly string[] => {
  const api = platform === "win32" ? win32 : posix;
  return api.normalize(path).split(api.sep).filter(Boolean);
};

const nvmManagerSubpath = (
  first: string,
  second: string,
  same: SegmentEquals,
): boolean =>
  (same(first, "versions") && same(second, "node")) ||
  nvmVersionDirectory(first);

const voltaImageNodeSubpath = (
  first: string,
  second: string,
  third: string,
  same: SegmentEquals,
): boolean =>
  same(first, "tools") && same(second, "image") && same(third, "node");

const homebrewNodeDirectory = (
  segment: string,
  same: SegmentEquals,
  platform: NodeJS.Platform,
): boolean =>
  same(segment, "node") ||
  (platform === "win32"
    ? segment.toLowerCase().startsWith("node@")
    : segment.startsWith("node@"));

// `latest` is mise's stable alias. A numbered install beside it is not.
const miseInstallSubpath = (
  versionSegment: string,
  same: SegmentEquals,
): boolean => versionSegment !== "" && !same(versionSegment, "latest");

const nvsInstallSubpath = (
  first: string,
  second: string,
  same: SegmentEquals,
): boolean => !same(first, "default") && nvsVersionDirectory(second);

const CONFIGURED_VERSION_MANAGER_MATCHERS: ReadonlyArray<
  readonly [
    string,
    (
      subpath: readonly string[],
      same: SegmentEquals,
      platform: NodeJS.Platform,
    ) => boolean,
  ]
> = [
  [
    "VOLTA_HOME",
    (subpath, same) =>
      voltaImageNodeSubpath(
        subpath[0] ?? "",
        subpath[1] ?? "",
        subpath[2] ?? "",
        same,
      ),
  ],
  [
    "NVM_DIR",
    (subpath, same) =>
      nvmManagerSubpath(subpath[0] ?? "", subpath[1] ?? "", same),
  ],
  [
    "NVM_HOME",
    (subpath, same) =>
      nvmManagerSubpath(subpath[0] ?? "", subpath[1] ?? "", same),
  ],
  [
    "FNM_DIR",
    (subpath, same) =>
      same(subpath[0] ?? "", "node-versions") && (subpath[1] ?? "") !== "",
  ],
  [
    "MISE_DATA_DIR",
    (subpath, same) =>
      same(subpath[0] ?? "", "installs") &&
      miseInstallSubpath(subpath[2] ?? "", same),
  ],
  [
    "MISE_INSTALLS_DIR",
    (subpath, same) => miseInstallSubpath(subpath[1] ?? "", same),
  ],
  [
    "ASDF_DATA_DIR",
    (subpath, same) =>
      same(subpath[0] ?? "", "installs") && (subpath[1] ?? "") !== "",
  ],
  [
    "NODENV_ROOT",
    (subpath, same) =>
      same(subpath[0] ?? "", "versions") && (subpath[1] ?? "") !== "",
  ],
  [
    "NVS_HOME",
    (subpath, same) =>
      nvsInstallSubpath(subpath[0] ?? "", subpath[1] ?? "", same),
  ],
  [
    "HOMEBREW_CELLAR",
    (subpath, same, platform) =>
      homebrewNodeDirectory(subpath[0] ?? "", same, platform),
  ],
];

const subpathUnderConfiguredRoot = (
  target: string,
  root: string | undefined,
  platform: NodeJS.Platform,
  same: SegmentEquals,
): readonly string[] | undefined => {
  if (root === undefined || root.trim() === "") return undefined;
  const api = platform === "win32" ? win32 : posix;
  if (!api.isAbsolute(target) || !api.isAbsolute(root)) return undefined;
  const targetSegments = normalizedPathSegments(target, platform);
  const subpath = (spelling: string): readonly string[] | undefined => {
    const rootSegments = normalizedPathSegments(spelling, platform);
    if (
      rootSegments.length === 0 ||
      targetSegments.length <= rootSegments.length
    )
      return undefined;
    return rootSegments.every((segment, index) =>
      same(targetSegments[index] ?? "", segment),
    )
      ? targetSegments.slice(rootSegments.length)
      : undefined;
  };
  const lexical = subpath(root);
  if (lexical !== undefined) return lexical;
  try {
    // Match canonical process paths without resolving stable candidate aliases.
    return subpath(realpathSync.native(root));
  } catch {
    // A missing configured root still supports the lexical comparison above.
    return undefined;
  }
};

const windowsSessionLauncherPath = (
  path: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): boolean => {
  const same = segmentEquals("win32");
  const segments = normalizedPathSegments(path, "win32");
  if (
    segments.some(
      (segment, index) =>
        same(segment, "fnm_multishells") && (segments[index + 1] ?? "") !== "",
    )
  )
    return true;
  return (
    subpathUnderConfiguredRoot(
      path,
      environmentValue(environment, "FNM_MULTISHELL_PATH", "win32"),
      "win32",
      same,
    ) !== undefined
  );
};

const windowsDurableLauncherPath = (
  path: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): string | undefined =>
  versionedLauncherPath(path, "win32", environment) ||
  windowsSessionLauncherPath(path, environment)
    ? undefined
    : path;

/** Cache directories named by the runner, including a pnpm `cache-dir` with no `pnpm` segment. */
const CONFIGURED_PACKAGE_CACHE_ROOTS = [
  "npm_config_cache",
  "npm_config_cache_dir",
  "BUN_INSTALL_CACHE_DIR",
] as const;

const configuredPackageCachePath = (
  path: string,
  platform: NodeJS.Platform,
  environment: Readonly<NodeJS.ProcessEnv>,
  same: SegmentEquals,
): boolean =>
  CONFIGURED_PACKAGE_CACHE_ROOTS.some(
    (name) =>
      subpathUnderConfiguredRoot(
        path,
        environmentValue(environment, name, platform),
        platform,
        same,
      ) !== undefined,
  );

const versionedConfiguredManagerSegment = (
  path: string,
  platform: NodeJS.Platform,
  environment: Readonly<NodeJS.ProcessEnv>,
  same: SegmentEquals,
): boolean =>
  CONFIGURED_VERSION_MANAGER_MATCHERS.some(([envVar, matchesSubpath]) => {
    const subpath = subpathUnderConfiguredRoot(
      path,
      environmentValue(environment, envVar, platform),
      platform,
      same,
    );
    return subpath !== undefined && matchesSubpath(subpath, same, platform);
  });

const versionedNvmOrVoltaSegment = (
  segments: readonly string[],
  index: number,
  same: SegmentEquals,
  platform: NodeJS.Platform,
): boolean => {
  const segment = segments[index] ?? "";
  const next = segments[index + 1] ?? "";
  const third = segments[index + 2] ?? "";
  const isNvm = same(segment, "nvm") || same(segment, ".nvm");
  const isVolta =
    same(segment, ".volta") || (platform === "win32" && same(segment, "volta"));
  return (
    (isNvm && nvmManagerSubpath(next, third, same)) ||
    (isVolta &&
      voltaImageNodeSubpath(next, third, segments[index + 3] ?? "", same))
  );
};

const versionedRuntimeManagerSegment = (
  segments: readonly string[],
  index: number,
  same: SegmentEquals,
  platform: NodeJS.Platform,
): boolean => {
  const segment = segments[index] ?? "";
  const next = segments[index + 1] ?? "";
  const third = segments[index + 2] ?? "";
  return (
    (same(segment, "node-versions") && same(third, "installation")) ||
    (same(segment, "Cellar") && homebrewNodeDirectory(next, same, platform)) ||
    versionedNvmOrVoltaSegment(segments, index, same, platform)
  );
};

const versionedPolyglotManagerSegment = (
  segments: readonly string[],
  index: number,
  same: SegmentEquals,
): boolean => {
  const segment = segments[index] ?? "";
  const next = segments[index + 1] ?? "";
  const third = segments[index + 2] ?? "";
  if (same(segment, "mise") && same(next, "installs"))
    return miseInstallSubpath(segments[index + 3] ?? "", same);
  return (
    ((same(segment, ".asdf") || same(segment, "asdf")) &&
      same(next, "installs")) ||
    ((same(segment, ".nodenv") || same(segment, "nodenv")) &&
      same(next, "versions")) ||
    ((same(segment, ".nvs") || same(segment, "nvs")) &&
      nvsInstallSubpath(next, third, same))
  );
};

const versionedLauncherPath = (
  path: string,
  platform: NodeJS.Platform,
  environment: Readonly<NodeJS.ProcessEnv> = {},
): boolean => {
  const segments = normalizedPathSegments(path, platform);
  const same = segmentEquals(platform);
  return (
    segments.some(
      (segment, index) =>
        versionedCacheSegment(
          segment,
          segments[index + 1] ?? "",
          segments[index + 2] ?? "",
          same,
        ) ||
        bunxExecutionCacheSegment(segments, index, platform, same) ||
        versionedPosixPackageSegment(segments, index, platform) ||
        versionedRuntimeManagerSegment(segments, index, same, platform) ||
        versionedPolyglotManagerSegment(segments, index, same),
    ) ||
    versionedConfiguredManagerSegment(path, platform, environment, same) ||
    configuredPackageCachePath(path, platform, environment, same)
  );
};

/** NVS keeps each installed runtime under `<root>/<remote>/<semver>`. */
const nvsVersionDirectory = (segment: string): boolean =>
  /^v?\d+\.\d+\.\d+/u.test(segment);

/** nvm-windows keeps each Node in `nvm/v<version>`, with no `versions/node`. */
const nvmVersionDirectory = (segment: string): boolean => {
  const version = segment.toLowerCase();
  const digit = version.codePointAt(1);
  return (
    version.startsWith("v") && digit !== undefined && digit >= 48 && digit <= 57
  );
};

/** Saved version-manager and package-cache paths need a different recovery than a session directory. */
export const transientLauncherRemediation = (
  paths: readonly string[],
  platform: NodeJS.Platform,
  followUp: string,
  environment: Readonly<NodeJS.ProcessEnv> = {},
): string => {
  const versioned = paths.filter((path) =>
    versionedLauncherPath(path, platform, environment),
  );
  const session = paths.filter(
    (path) => !versionedLauncherPath(path, platform, environment),
  );
  const sentences = [
    ...(session.length === 0
      ? []
      : [`The saved launcher uses a session path (${session.join(", ")}).`]),
    ...(versioned.length === 0
      ? []
      : [
          `The saved launcher uses a version-manager or package-cache path (${versioned.join(", ")}). Install Node and REA from a durable location, or add a stable alias on PATH.`,
        ]),
  ];
  return `${sentences.join(" ")} ${followUp}`;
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
  if (paths.length === 0) return [];
  const versioned = (path: string) =>
    versionedLauncherPath(path, platform, environment);
  if (platform === "win32")
    return paths.filter(
      (path) =>
        versioned(path) || windowsSessionLauncherPath(path, environment),
    );
  const roots = transientLauncherRoots(environment);
  return paths.filter(
    (path) => usesTransientLauncherPath(path, roots) || versioned(path),
  );
};

/** Prefer an executable PATH alias that proves the same selected REA file. */
const registrationEntrypointPath = (
  entrypoint: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): string | undefined =>
  // A Windows command shim is a different program; file identity cannot prove
  // its script target. A versioned or session-path spelling is not durable.
  platform === "win32"
    ? windowsDurableLauncherPath(entrypoint, environment)
    : sameFileExecutableAlias(
        entrypoint,
        PRODUCT_IDENTITY.cliBinary,
        environment,
        directEntrypointIdentity,
      );

/** Prefer a same-file runtime alias that can survive its manager's version switch. */
export const registrationRuntimePath = (
  executable: string,
  runtime: JavaScriptRuntime["id"],
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  excludedPath?: string,
): string | undefined =>
  platform === "win32"
    ? windowsDurableLauncherPath(executable, environment)
    : sameFileExecutableAlias(
        executable,
        runtime,
        environment,
        entrypointIdentity,
        excludedPath,
      );

/** Preserve aliases only when the execution form and selected file agree. */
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
  return (
    prior.entrypoint !== undefined &&
    prior.identity === "owned" &&
    prior.installation === "current" &&
    prior.launch === requestedFacts.launch &&
    (prior.launch !== "managed_shim" || prior.independentFallback === true)
  );
};

export interface ClientRegistrationCommandFacts {
  readonly identity: ClientRegistrationCommandIdentity;
  /** Execution form is separate from ownership of the selected REA file. */
  readonly launch:
    | "runtime_script"
    | "managed_shim"
    | "direct"
    | "package_runner"
    | "unknown";
  /** Selected absolute launcher/script path; excludes package and unresolved PATH commands. */
  readonly entrypoint: string | undefined;
  /**
   * Whether an owned absolute launcher selects this installation (runtime and
   * REA entry) or another installed REA package or runtime. Absent when no
   * owned absolute launcher was resolved.
   */
  readonly installation?: "current" | "other";
  /** The fallback must reach the current interpreter without the shim's sibling. */
  readonly independentFallback?: boolean;
  readonly package:
    | {
        readonly reference: string;
        readonly exactVersion: string | undefined;
      }
    | undefined;
}

/** Parse package identity once, retaining exact source spelling and version facts. */
export const inspectClientRegistrationCommand = (
  command: readonly string[],
  currentCommandPath: string | undefined,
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
  return inspectDirectRegistrationCommand(command, currentCommandPath);
};

/** Ownership-only consumers share the same parsed command facts. */
export const classifyClientRegistrationCommand = (
  command: readonly string[],
  currentCommandPath: string | undefined,
): ClientRegistrationCommandIdentity =>
  inspectClientRegistrationCommand(command, currentCommandPath).identity;

/** A saved wrapper around an Aube shim, with its fallback runtime. */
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

const inspectDirectRegistrationCommand = (
  command: readonly string[],
  currentCommandPath: string | undefined,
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
      return {
        identity: "unknown",
        launch: "runtime_script",
        entrypoint: undefined,
        package: undefined,
      };
    const interpreterIdentity = entrypointIdentity(
      interpreter,
      process.execPath,
    );
    if (interpreterIdentity !== "owned")
      return {
        ...(currentPathAvailable && interpreterIdentity === "foreign"
          ? otherRuntimeScriptOwnership(entrypoint, currentCommandPath)
          : { identity: "unknown" }),
        launch: "runtime_script",
        entrypoint: undefined,
        package: undefined,
      };
    // The proven current runtime owns script selection: Node normalizes argv,
    // while Bun follows native traversal through symlink/.. on POSIX.
    const selectedEntrypoint = normalizeEntrypointPath(entrypoint);
    return {
      launch: "runtime_script",
      ...(selectedEntrypoint === undefined || !currentPathAvailable
        ? { identity: "unknown" }
        : entrypointOwnership(
            entrypointIdentity(selectedEntrypoint, currentCommandPath),
            selectedEntrypoint,
          )),
      entrypoint: selectedEntrypoint,
      package: undefined,
    };
  }
  if (command.length === 2 && command[1] === "mcp") {
    const executable = command[0] ?? "";
    if (executable === PRODUCT_IDENTITY.cliBinary)
      return {
        identity: "owned",
        launch: "direct",
        entrypoint: undefined,
        package: undefined,
      };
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
          return {
            identity: "unknown",
            launch: "direct",
            entrypoint: undefined,
            package: undefined,
          };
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
        launch: "direct",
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
      return {
        identity: "unknown",
        launch: "direct",
        entrypoint: undefined,
        package: undefined,
      };
  }
  return {
    identity: "foreign",
    launch: "unknown",
    entrypoint: undefined,
    package: undefined,
  };
};
