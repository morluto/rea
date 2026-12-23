import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(
  resolve(process.execPath, "../../lib/node_modules/npm/package.json"),
);
const { checkPlatform } = require("npm-install-checks");
const packages = async (root) =>
  JSON.parse(await readFile(resolve(root, "package-lock.json"), "utf8"))
    .packages;
const original = await packages(process.argv[2]);
const patched = await packages(process.argv[3]);

for (const [name, entry] of Object.entries(original)) {
  if (!entry.resolved) continue;
  const source = patched[name];
  assert.equal(source.integrity, entry.integrity, name);
  if (entry.optional) {
    try {
      checkPlatform(entry);
    } catch (error) {
      if (error.code !== "EBADPLATFORM") throw error;
      assert.equal(source.resolved, entry.resolved, name);
      continue;
    }
  }
  assert.match(source.resolved, /^file:\/nix\/store\//u, name);
}
