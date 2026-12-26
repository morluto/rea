import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { processHasStopped } from "../../support/process/observePosixProcess.js";
import { processTest } from "../../support/process/processFixture.js";

processTest.skipIf(process.platform === "win32")(
  "stops a stalled readiness CLI probe and closes its owner before reporting",
  async ({ processes }) => {
    const root = await createTestTempDirectory("rea-readiness-cli-cleanup-");
    const script = resolve("scripts/verify-reconstruction-readiness.mjs");
    const owner = resolve("scripts/lib/verify-commands.mjs");
    const hook = join(root, "owner-probe.mjs");
    const controlledOwner = join(root, "deadline-probe.mjs");
    const receipt = join(root, "cli-pid");
    const closed = join(root, "owner-closed");
    const report = join(root, "report.json");
    await mkdir(join(root, "scripts"), { recursive: true });
    await mkdir(join(root, "build/conformance/c"), { recursive: true });
    await writeFile(
      join(root, "scripts/rea.mjs"),
      `
import { writeFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
await writeFile(${JSON.stringify(receipt)}, String(process.pid));
await setTimeout(5_000);
throw new Error("Readiness CLI fixture ran to completion without a deadline");
`,
    );
    await writeFile(
      controlledOwner,
      `
import { writeFile } from "node:fs/promises";
import { createVerifierCommands as create } from ${JSON.stringify(pathToFileURL(owner).href)};
export async function createVerifierCommands() {
  const owner = await create();
  return {
    async exec(command, args, options) {
      if (!Number.isSafeInteger(options.timeout) || options.timeout <= 0)
        throw new Error("Readiness did not configure a finite command deadline");
      if (options.maxBuffer !== 64 * 1_024 * 1_024)
        throw new Error("Readiness changed the probe output ceiling");
      return owner.exec(command, args, { ...options, timeout: 1_500 });
    },
    async close() {
      await owner.close();
      await writeFile(${JSON.stringify(closed)}, "confirmed");
    },
  };
}
`,
    );
    await writeFile(
      hook,
      `
import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === ${JSON.stringify(pathToFileURL(script).href)} && specifier === "./lib/verify-commands.mjs")
      return next(${JSON.stringify(pathToFileURL(controlledOwner).href)}, context);
    return next(specifier, context);
  },
});
`,
    );

    const result = await processes.run(
      process.execPath,
      ["--import", hook, script],
      { cwd: root, env: { ...process.env, REA_READINESS_REPORT_PATH: report } },
    );

    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.stderr).toMatch(/reason: 'timeout'/u);
    expect(await readFile(closed, "utf8")).toBe("confirmed");
    const pid = Number(await readFile(receipt, "utf8"));
    expect(pid).toBeGreaterThan(0);
    expect(await processHasStopped(pid)).toBe(true);
    expect(result.stdout).toBe("");
    await expect(access(report)).rejects.toMatchObject({ code: "ENOENT" });
  },
);
