import { posix, win32 } from "node:path";
import {
  homeDirectoryFromEnvironment,
  selectedHomeDirectorySettings,
} from "../config/homeDirectory.js";
import {
  absoluteCallerPath,
  appendCallerPath,
  isQualifiedCallerPath,
} from "./callerPath.js";

const selectedXdgCacheRoot = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): string | undefined => {
  if (platform === "darwin") return undefined;
  const xdg = environment.XDG_CACHE_HOME;
  return xdg !== undefined && isQualifiedCallerPath(xdg, platform)
    ? xdg
    : undefined;
};

export const reaCacheLocationSettings = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): readonly string[] => [
  ...(platform === "darwin" ? [] : ["XDG_CACHE_HOME"]),
  ...(selectedXdgCacheRoot(environment, platform) === undefined
    ? selectedHomeDirectorySettings(platform, environment)
    : []),
];

export const defaultKunaCacheDirectory = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  home?: string,
): string => reaCacheDirectory(environment, platform, "kuna", home);

export const ghidraBridgeBundleCacheDirectory = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  home?: string,
): string => reaCacheDirectory(environment, platform, "ghidra-bridge", home);

export const reaCacheDirectory = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  name: string,
  home?: string,
): string => {
  const root =
    selectedXdgCacheRoot(environment, platform) ??
    appendCallerPath(
      home ?? homeDirectoryFromEnvironment(environment, platform),
      platform === "darwin" ? "Library/Caches" : ".cache",
      platform,
    );
  return appendCallerPath(root, `rea/${name}`, platform);
};

export const sameLexicalDirectory = (
  left: string,
  right: string,
  platform: NodeJS.Platform,
): boolean =>
  lexicalDirectory(left, platform) === lexicalDirectory(right, platform);

export const withinLexicalDirectory = (
  child: string,
  parent: string,
  platform: NodeJS.Platform,
): boolean => {
  const base = lexicalDirectory(parent, platform);
  const inner = lexicalDirectory(child, platform);
  const separator = (platform === "win32" ? win32 : posix).sep;
  return (
    inner === base ||
    inner.startsWith(base.endsWith(separator) ? base : base + separator)
  );
};

const lexicalDirectory = (value: string, platform: NodeJS.Platform): string => {
  const pathApi = platform === "win32" ? win32 : posix;
  const normalized = absoluteCallerPath(value, { platform });
  const root = pathApi.parse(normalized).root;
  let end = normalized.length;
  while (
    end > root.length &&
    normalized.charCodeAt(end - 1) === pathApi.sep.charCodeAt(0)
  )
    end -= 1;
  return normalized.slice(0, end);
};
