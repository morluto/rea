import { dirname, isAbsolute, resolve, sep } from "node:path";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { tmpdir } from "node:os";

const hasDotPrefixElement = (directory: string): boolean =>
  resolve(directory)
    .split(sep)
    .some((element) => element.startsWith("."));

const nearestSafeAncestor = (directory: string): string | undefined => {
  let current = resolve(directory);
  for (;;) {
    if (!hasDotPrefixElement(current)) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
};

export interface GhidraSessionRootOptions {
  readonly base?: string;
  readonly fallback?: string;
  readonly platform?: NodeJS.Platform;
}

export const ghidraSessionRoot = (
  options: GhidraSessionRootOptions = {},
): string => {
  const base = resolve(options.base ?? tmpdir());
  if (!hasDotPrefixElement(base)) return base;
  const platform = options.platform ?? HOST_PLATFORM.platform;
  const fallback =
    options.fallback ?? (platform === "win32" ? undefined : "/tmp");
  if (
    fallback !== undefined &&
    isAbsolute(fallback) &&
    !hasDotPrefixElement(fallback)
  )
    return resolve(fallback);
  return nearestSafeAncestor(base) ?? base;
};
