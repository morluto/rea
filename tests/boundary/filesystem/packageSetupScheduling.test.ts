import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";

import { verifyPackageSetup } from "../../../scripts/verify-package-setup.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const redirected = vi.hoisted(() => vi.fn<() => Promise<void>>(async () => {}));
vi.mock("../../../scripts/lib/verify-setup-terminal.mjs", () => ({
  verifyInteractiveSetup: async () => {},
  verifyRedirectedStdoutSetup: redirected,
}));

type Setup = Parameters<typeof verifyPackageSetup>[0];

async function setupFixture(
  supportedSetupHost: boolean,
  runWithStatus: Setup["commands"]["runWithStatus"],
) {
  const home = await createTestTempDirectory("rea-setup-scheduling-");
  const cli = resolve("scripts/rea.mjs");
  const amp = join(home, ".config", "amp");
  await mkdir(amp, { recursive: true });
  await writeFile(
    join(amp, "settings.json"),
    JSON.stringify({
      "amp.mcpServers": {
        rea: { command: process.execPath, args: [cli, "mcp"] },
      },
    }),
  );
  const claudeConfig = join(home, "claude.json");
  const cursorConfig = join(home, "cursor.json");
  for (const path of [claudeConfig, cursorConfig])
    await writeFile(path, '{"existing":true}\n');
  return verifyPackageSetup({
    commands: { run: async () => "", runWithStatus, adopt: () => {} },
    cli,
    packageRunnerCli: cli,
    expectedToolCount: 1,
    home,
    root: home,
    environment: { HOME: home },
    npxLog: join(home, "npx.log"),
    claudeConfig,
    cursorConfig,
    cursorTarget: cursorConfig,
    codexConfig: join(home, "codex.toml"),
    codexTarget: join(home, "managed.toml"),
    supportedSetupHost,
    hopperSetupSupported: false,
  });
}

it("collects both redirected output and dry-run failures without applying setup", async () => {
  const terminal = new Error("redirected setup failed");
  const plan = new Error("dry run failed");
  redirected.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    throw terminal;
  });
  const calls: string[] = [];
  await expect(
    setupFixture(true, async (_, args) => {
      calls.push(args.join(" "));
      throw plan;
    }),
  ).rejects.toMatchObject({ errors: [plan, terminal] });
  expect(calls).toEqual(["setup --all-detected --dry-run --json"]);
});

it("waits for the started first-run check on plan failure and skips readback", async () => {
  const plan = new Error("plan failed");
  const peer = new Error("first-run failed");
  const unexpected: string[] = [];
  await expect(
    setupFixture(true, async (_, args) => {
      if (args.includes("--dry-run"))
        return {
          status: 0,
          stdout: JSON.stringify({
            status: "planned",
            plannedActions: [
              { kind: "configure_client" },
              { kind: "install_skill" },
            ],
            appliedActions: [],
          }),
        };
      if (args.includes("--all-detected")) {
        if (!args.includes("--yes")) throw plan;
        return { status: 0, stdout: '{"status":"ready"}' };
      }
      if (args.includes("claude_code")) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        throw peer;
      }
      unexpected.push(args.join(" "));
      throw new Error("unexpected setup command");
    }),
  ).rejects.toMatchObject({ errors: [plan, peer] });
  expect(unexpected).toEqual([]);
});

it("runs only the original setup plans after apply on unsupported hosts", async () => {
  const calls: string[] = [];
  await setupFixture(false, async (_, args) => {
    calls.push(args.join(" "));
    return { status: 1, stdout: '{"status":"needs_human"}' };
  });
  expect(calls).toEqual([
    "setup --all-detected --dry-run --json",
    "setup --yes --all-detected --json",
    "setup --all-detected --json",
    "setup --client claude_desktop --client codex --client cursor --install-hopper --json",
  ]);
});
