import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { processTest } from "../../support/process/processFixture.js";

processTest.for([
  {
    script: "scripts/verify-release-artifact.mjs",
    args: ["staged-package.tgz", "1.2.3"],
    prefix: "rea-release-rehearsal-",
  },
  {
    script: "scripts/verify-published-package.mjs",
    args: ["1.2.3"],
    prefix: "rea-published-canary-",
  },
])(
  "removes the canary workspace when $script cannot start its command owner",
  async ({ script, args, prefix }, { processes }) => {
    const root = await createTestTempDirectory("rea-release-canary-startup-");
    const workspaceParent = join(root, "workspace-parent");
    await mkdir(workspaceParent);
    const hook = join(root, "command-owner-startup.mjs");
    const failure = "controlled package command owner startup failure";
    await writeFile(
      hook,
      `
import { readdirSync } from "node:fs";
import { registerHooks } from "node:module";
registerHooks({
  load(url, context, next) {
    if (url === ${JSON.stringify(pathToFileURL(resolve("dist/contracts/toolContracts.js")).href)})
      throw new Error("Canary loaded the tool catalog before installation");
    if (url !== ${JSON.stringify(pathToFileURL(resolve("scripts/lib/package-command-owner.mts")).href)}) {
      return next(url, context);
    }
    const entries = readdirSync(${JSON.stringify(workspaceParent)});
    if (entries.length !== 1 || !entries[0].startsWith(${JSON.stringify(prefix)}))
      throw new Error("Expected the owned canary workspace before startup");
    throw new Error(${JSON.stringify(failure)});
  },
});
`,
    );
    const result = await processes.run(
      process.execPath,
      ["--import", hook, script, ...args],
      {
        env: {
          ...process.env,
          TMPDIR: workspaceParent,
          TMP: workspaceParent,
          TEMP: workspaceParent,
        },
      },
    );

    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.stderr).toContain(failure);
    expect(result.stdout).toBe("");
    expect(await readdir(workspaceParent)).toEqual([]);
  },
);
