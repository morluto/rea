import { spawnSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { asRecord } from "../../../src/kernel/isRecord.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("rejects a registry command disconnected from the CLI", async () => {
  const root = await createTestTempDirectory("rea-registry-command-");
  const script = "scripts/verify-mcp-registry-metadata.mjs";
  await mkdir(join(root, "scripts"));
  await copyFile(script, join(root, script));
  await copyFile("server.json", join(root, "server.json"));
  const source = await readFile("package.json", "utf8");
  const manifest = asRecord(JSON.parse(source));
  for (const valid of [true, false]) {
    const bin = {
      ...asRecord(manifest?.bin),
      "rea-agents": valid ? "scripts/rea.mjs" : "scripts/other.mjs",
    };
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ ...manifest, bin }),
    );
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status).toBe(valid ? 0 : 1);
    if (!valid) expect(result.stderr).toContain("scripts/rea.mjs");
  }
});
