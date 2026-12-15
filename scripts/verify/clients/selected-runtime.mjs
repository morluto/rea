import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Read contracts from the REA runtime a verifier launches, so catalog and
 * Evidence expectations describe that runtime rather than this checkout. Each
 * verifier keeps its own admission and compatibility checks.
 */
export async function importSelectedRuntime(
  runtimeRoot,
  distModule,
  exportNames,
) {
  const module = await import(
    pathToFileURL(join(runtimeRoot, "dist", distModule)).href
  );
  for (const name of exportNames)
    assert.notEqual(
      module[name],
      undefined,
      `Selected REA runtime ${runtimeRoot} has no ${name} export in dist/${distModule}`,
    );
  return module;
}
