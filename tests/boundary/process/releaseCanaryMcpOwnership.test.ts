import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { processTest } from "../../support/process/processFixture.js";

processTest.skipIf(process.platform === "win32")(
  "verifyCanaryMcp supervises the MCP child, surfaces stderr on failure, and sweeps token-owned descendants",
  { timeout: 60_000 },
  async () => {
    const root = await createTestTempDirectory("rea-canary-mcp-ownership-");
    const pidFile = join(root, "grandchild.pid");
    const tokenFile = join(root, "run-token.txt");
    const failingLauncher = join(root, "failing-launcher.mjs");

    await writeFile(
      failingLauncher,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const token = process.env.REA_PROCESS_RUN_ID ?? "";
writeFileSync(${JSON.stringify(tokenFile)}, token, "utf8");
const grandchild = spawn(
  process.execPath,
  ["-e", "setInterval(() => {}, 60_000)"],
  { detached: true, stdio: "ignore", env: process.env },
);
writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid), "utf8");
grandchild.unref();
process.stderr.write("canary-mcp-failure-diagnostic\\n");
process.exit(1);
`,
      "utf8",
    );

    const { verifyCanaryMcp } = (await import(
      pathToFileURL(resolve("scripts/lib/release-package-canary.mjs")).href
    )) as {
      verifyCanaryMcp: (
        launcher: string,
        workspace: string,
        options: {
          environment: Record<string, string>;
          commands: {
            adopt: (
              owner: { close: () => Promise<void> },
              label: string,
            ) => void;
          };
        },
      ) => Promise<{ mcpTools: number; canonicalMcpTools: number }>;
    };

    const environment = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
    const adopted: Array<{ close: () => Promise<void> }> = [];
    const commands = {
      adopt(owner: { close: () => Promise<void> }) {
        adopted.push(owner);
      },
    };

    let caught: unknown;
    try {
      await verifyCanaryMcp(failingLauncher, root, { environment, commands });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(
      "canary-mcp-failure-diagnostic",
    );

    const token = await readFile(tokenFile, "utf8");
    expect(token.length).toBeGreaterThan(0);

    const grandchildPid = Number(await readFile(pidFile, "utf8"));
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    let alive = true;
    try {
      process.kill(grandchildPid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
    }
    expect(alive).toBe(false);

    const realResult = await verifyCanaryMcp(resolve("scripts/rea.mjs"), root, {
      environment,
      commands,
    });
    expect(realResult.mcpTools).toBeGreaterThan(0);
    expect(realResult.mcpTools).toBe(realResult.canonicalMcpTools);
  },
);
