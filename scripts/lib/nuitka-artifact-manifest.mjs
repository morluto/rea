/** Manifest-driven artifact selection for the Nuitka verification lane.
 *
 * A valid manifest is authoritative for the run that wrote it; only a
 * missing or unreadable manifest falls back to directory discovery. Kept in
 * a module so the selection rule is unit-testable without the CLI lane.
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Paths a manifest declares, in either harness shape: the macOS/linux
 * generator writes `records[].artifact.path`, the Windows harness writes
 * `artifacts[].path` (relative to the manifest). */
const declaredPaths = (manifest) => {
  // `JSON.parse` accepts `null` and scalars; a manifest that is not an object
  // declares nothing, and reading its fields would throw past this module's
  // caller and skip every later sample root.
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
  // A valid manifest whose records name no artifact is authoritative even
  // when it selects nothing: falling back to directory discovery would
  // re-check stale products left by an earlier run.
  if (named.length === 0) return [];
  const existing = named
    .map((path) => resolvedPath(root, path))
    .filter((path) => existsSync(path));
  // Every declared path is gone, so this manifest describes another location
  // (samples copied or moved). It cannot speak for this root, and directory
  // discovery does instead.
  if (existing.length === 0) return undefined;
  return existing;
};
