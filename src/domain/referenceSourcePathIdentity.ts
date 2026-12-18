import { posix } from "node:path";
import { err, ok, type Result } from "./result.js";

export interface ReferenceSourcePathLookup {
  readonly has: (path: string) => boolean;
  readonly resolve: (path: string) => string | undefined;
  readonly resolveCandidates: (paths: readonly string[]) => string | undefined;
}

export const createReferenceSourcePathLookup = (
  paths: Iterable<string>,
): ReferenceSourcePathLookup => {
  const exact = new Set(paths);
  const canonical = new Map<string, string | null>();
  for (const path of exact) {
    const key = path.normalize("NFC");
    canonical.set(key, canonical.has(key) ? null : path);
  }
  const equivalent = (path: string): string | undefined =>
    canonical.get(path.normalize("NFC")) ?? undefined;
  const has = (path: string): boolean =>
    exact.has(path) || canonical.has(path.normalize("NFC"));
  const resolve = (path: string): string | undefined =>
    exact.has(path) ? path : equivalent(path);
  return {
    has,
    resolve,
    resolveCandidates: (candidates) =>
      candidates.find((path) => exact.has(path)) ??
      candidates.map(equivalent).find((path) => path !== undefined),
  };
};

export const isPortableAbsoluteReferenceTarget = (target: string): boolean =>
  target.startsWith("/") ||
  /^[A-Za-z]:[\\/]/u.test(target) ||
  /^\\\\[^\\/]+[\\/][^\\/]+/u.test(target);

export const decodeReferenceSourceModuleUrlPath = (
  value: string,
): Result<string, string> => {
  if (/%2f/iu.test(value))
    return err(
      "Historical module URL paths cannot contain percent-encoded slash bytes.",
    );
  try {
    const decoded = decodeURIComponent(value);
    return decoded.includes("\0")
      ? err("The decoded historical module URL path contains NUL.")
      : ok(decoded);
  } catch (cause: unknown) {
    if (!(cause instanceof URIError)) throw cause;
    return err(
      "The historical module URL path contains malformed percent encoding.",
    );
  }
};

export const rebaseReferenceSourceTarget = (
  linkPath: string,
  target: string,
): string => {
  const relative = posix.relative(posix.dirname(linkPath), target) || ".";
  return target.endsWith("/") ? `${relative}/` : relative;
};
