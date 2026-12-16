import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import type { BigIntStats, Stats } from "node:fs";
import { extname } from "node:path";

const windowsLaunchableExtensions = new Set([".bat", ".cmd", ".com", ".exe"]);

export const hostExecutableMarking = (
  path: string,
  metadata: Pick<Stats | BigIntStats, "mode" | "isFile" | "isSymbolicLink">,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): boolean =>
  metadata.isSymbolicLink()
    ? false
    : platform === "win32"
      ? metadata.isFile() &&
        windowsLaunchableExtensions.has(extname(path).toLowerCase())
      : typeof metadata.mode === "bigint"
        ? (metadata.mode & 0o111n) !== 0n
        : (metadata.mode & 0o111) !== 0;
