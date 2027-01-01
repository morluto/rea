import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const require = createRequire(
  resolve(process.execPath, "../../lib/node_modules/npm/package.json"),
);
const { checkPlatform } = require("npm-install-checks");
const [original, patched] = JSON.parse(readFileSync(0, "utf8"));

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
