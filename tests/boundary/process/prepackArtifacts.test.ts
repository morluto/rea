import { spawnSync } from "node:child_process";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("rejects incomplete artifacts when repacking without source", async () => {
  const root = await createTestTempDirectory("rea-prepack-");
  const script = "scripts/prepack.mjs";
  for (const dir of [
    "scripts/lib",
    "dist/mcp",
    "dist/cli-runtime",
    "dist/cli",
    "skills/reverse-engineer-anything",
  ])
    await mkdir(join(root, dir), { recursive: true });
  await copyFile(script, join(root, script));
  for (const file of [
    "scripts/rea.mjs",
    "scripts/plugin-mcp-launcher.mjs",
    "scripts/lib/cli-compiled-runtime.mjs",
    "scripts/lib/cli-process-environment.mjs",
    "scripts/lib/cli-runtime-files.mjs",
    "scripts/lib/runtime-admission.mjs",
    ...["main", "mcp/main", "mcpDoctor", "cli", "cli/cliOutput"].map(
      (name) => `dist/${name}.js`,
    ),
    ...[
      "cli",
      "cliOneShot",
      "cliBuiltinArguments",
      "cliResultOutput",
      "mcpDoctor",
    ].map((name) => `dist/cli-runtime/${name}.js`),
    "skills/reverse-engineer-anything/SKILL.md",
  ])
    await writeFile(join(root, file), "fixture");
  const pack = () =>
    spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  expect(pack().status).toBe(0);
  await writeFile(join(root, "dist/main.js"), "");
  const emptyArtifact = pack();
  expect(emptyArtifact.status).toBe(1);
  expect(emptyArtifact.stderr).toContain("dist/main.js");
  await writeFile(join(root, "dist/main.js"), "restored");
  await rm(join(root, "scripts/rea.mjs"));
  const missingLauncher = pack();
  expect(missingLauncher.status).toBe(1);
  expect(missingLauncher.stderr).toContain("rea.mjs");
});
