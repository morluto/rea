import { posix, win32 } from "node:path";

import { HOST_PLATFORM } from "../platform/HostPlatform.js";

export const windowsShellDrivePath = (
  path: string,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): string | undefined => {
  if (platform !== "win32" || path.includes("\\")) return undefined;
  const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(path);
  if (match === null) return undefined;
  return `${match[1]?.toUpperCase()}:/${match[2] ?? ""}`;
};

export const isQualifiedCallerPath = (
  path: string,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): boolean =>
  platform === "win32"
    ? win32.isAbsolute(path) && win32.parse(path).root.length > 1
    : posix.isAbsolute(path);

export const hasParentTraversal = (path: string): boolean =>
  path.split("/").includes("..");

export const appendCallerPath = (
  parent: string,
  child: string,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): string =>
  platform === "win32"
    ? win32.join(parent, child)
    : parent === ""
      ? child
      : `${parent.endsWith("/") ? parent : `${parent}/`}${child}`;

export const absoluteCallerPath = (
  path: string,
  {
    cwd,
    platform = HOST_PLATFORM.platform,
  }: {
    readonly cwd?: string | undefined;
    readonly platform?: NodeJS.Platform;
  } = {},
): string => {
  if (platform === "win32")
    return isQualifiedCallerPath(path, platform)
      ? win32.resolve(path)
      : win32.resolve(cwd ?? process.cwd(), path);
  if (!posix.isAbsolute(path)) {
    const selectedCwd = cwd ?? process.cwd();
    if (cwd === undefined && !posix.isAbsolute(selectedCwd))
      throw new TypeError(
        `Cannot resolve ${path} with POSIX semantics from the non-POSIX working directory ${selectedCwd}`,
      );
    const base = posix.isAbsolute(selectedCwd)
      ? selectedCwd
      : absoluteCallerPath(selectedCwd, { platform });
    return absoluteCallerPath(`${base}/${path}`, { platform });
  }
  const segments = path
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  const directory = /\/\.?$/u.test(path) && segments.length > 0;
  return `/${segments.join("/")}${directory ? "/" : ""}`;
};

export const absoluteCallerSelection = (
  path: string,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): string => {
  if (path === "" || isQualifiedCallerPath(path, platform)) return path;
  try {
    const resolved = absoluteCallerPath(path, { platform });
    return isQualifiedCallerPath(resolved, platform) ? resolved : path;
  } catch {
    return path;
  }
};
