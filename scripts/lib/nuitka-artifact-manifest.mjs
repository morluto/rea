import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const declaredPaths = (manifest) => {
  if (typeof manifest !== "object" || manifest === null) return undefined;
  if (Array.isArray(manifest.records))
    return manifest.records.map((record) => record?.artifact?.path);
  if (Array.isArray(manifest.artifacts))
    return manifest.artifacts.map((artifact) => artifact?.path);
  return undefined;
};

const resolvedPath = (root, path) =>
  isAbsolute(path) ? path : join(root, path);

export const collectFromManifest = (root) => {
  const manifestPath = join(root, "manifest.json");
  if (!existsSync(manifestPath)) return undefined;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return undefined;
  }
  const paths = declaredPaths(manifest);
  if (paths === undefined) return undefined;
  const named = paths.filter(
    (path) => typeof path === "string" && path.length > 0,
  );
  if (named.length === 0) return [];
  const existing = named
    .map((path) => resolvedPath(root, path))
    .filter((path) => existsSync(path));
  if (existing.length === 0) return undefined;
  return existing;
};
