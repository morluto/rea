import { spawn } from "node:child_process";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const launcher = fileURLToPath(
  new URL("../../../scripts/antigravity-mcp-launcher.mjs", import.meta.url),
);

const pluginFixture = async (runtime: string) => {
  const workspace = await createTestTempDirectory("rea-ag-plugin-");
  const root = join(workspace, "plugin with spaces");
  await mkdir(join(root, "scripts"), { recursive: true });
  await mkdir(join(root, "dist/mcp"), { recursive: true });
  const entry = join(root, "scripts/antigravity-mcp-launcher.mjs");
  await copyFile(launcher, entry);
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "rea-agents", version: "7.0.0", type: "module" }),
  );
  await writeFile(join(root, "dist/mcp/main.js"), "");
  await writeFile(join(root, "scripts/rea.mjs"), runtime);
  return { workspace, root, entry };
};

const start = (
  entry: string,
  cwd: string,
  args = ["7.0.0"],
  env: Record<string, string | undefined> = {},
) => {
  const mergedEnv = { ...process.env, ...env };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete mergedEnv[key];
  }
  const child = spawn(process.execPath, [entry, ...args], {
    cwd,
    env: mergedEnv,
    stdio: "pipe",
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (bytes: Buffer) => {
    stdout += bytes.toString();
  });
  child.stderr.on("data", (bytes: Buffer) => {
    stderr += bytes.toString();
  });
  const closed = new Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await closed;
  });
  return { child, closed };
};

it("runs the matching built root runtime and preserves cwd, stdio, and exit status", async () => {
  const { root, entry } = await pluginFixture(`
    process.stderr.write(JSON.stringify({ pid: process.pid, args: process.argv.slice(2), cwd: process.cwd() }));
    process.stdin.pipe(process.stdout);
    process.stdin.on("end", () => { process.exitCode = 7; });
  `);
  const caller = await createTestTempDirectory("rea-ag-caller-");
  const cwd = join(caller, "caller with spaces");
  await mkdir(cwd);
  const { child, closed } = start(entry, cwd, ["7.0.0"], {
    PLUGIN_ROOT: root,
    PLUGIN_DATA: undefined,
  });
  child.stdin.end('{"jsonrpc":"2.0","id":1}\n');
  const result = await closed;
  expect(result).toMatchObject({
    code: 7,
    stdout: '{"jsonrpc":"2.0","id":1}\n',
  });
  expect(JSON.parse(result.stderr)).toEqual({
    pid: child.pid,
    args: ["mcp"],
    cwd,
  });
});

it("resolves a cached runtime inside PLUGIN_DATA when plugin root has no dist build", async () => {
  const { workspace, root, entry } = await pluginFixture(
    'process.stdout.write("unexpected root");',
  );
  await rm(join(root, "dist"), { recursive: true, force: true });
  const pluginData = join(workspace, "plugin data with spaces");
  const cachedPackage = join(pluginData, "runtime/node_modules/rea-agents");
  await mkdir(join(cachedPackage, "dist/mcp"), { recursive: true });
  await mkdir(join(cachedPackage, "scripts"), { recursive: true });
  await writeFile(
    join(cachedPackage, "package.json"),
    JSON.stringify({ name: "rea-agents", version: "7.0.0", type: "module" }),
  );
  await writeFile(join(cachedPackage, "dist/mcp/main.js"), "");
  await writeFile(
    join(cachedPackage, "scripts/rea.mjs"),
    `
    process.stderr.write(JSON.stringify({ args: process.argv.slice(2), source: "plugin-data" }));
    process.stdin.pipe(process.stdout);
    process.stdin.on("end", () => { process.exitCode = 0; });
    `,
  );

  const { child, closed } = start(entry, root, ["7.0.0"], {
    PLUGIN_ROOT: root,
    PLUGIN_DATA: pluginData,
  });
  child.stdin.end('{"jsonrpc":"2.0","id":2}\n');
  const result = await closed;
  expect(result.code).toBe(0);
  expect(result.stdout).toBe('{"jsonrpc":"2.0","id":2}\n');
  expect(JSON.parse(result.stderr)).toEqual({
    args: ["mcp"],
    source: "plugin-data",
  });
});

it.each([["latest"], ["7.0.0&echo wrong"], ["7.0.0", "extra"], []])(
  "rejects a non-exact or extra version argument: %j",
  async (...args) => {
    const { root, entry } = await pluginFixture(
      'process.stdout.write("unexpected");',
    );
    const { child, closed } = start(entry, root, args, {
      PLUGIN_ROOT: root,
      PLUGIN_DATA: undefined,
    });
    child.stdin.end();
    expect(await closed).toEqual({
      code: 1,
      stdout: "",
      stderr:
        "REA Antigravity plugin requires one exact rea-agents@VERSION pin.\n",
    });
  },
);

it("rejects a mismatched built root runtime when PLUGIN_DATA is unset", async () => {
  const { root, entry } = await pluginFixture(
    'process.stdout.write("unexpected");',
  );
  const { child, closed } = start(entry, root, ["6.9.0"], {
    PLUGIN_ROOT: root,
    PLUGIN_DATA: undefined,
  });
  child.stdin.end();
  expect(await closed).toEqual({
    code: 1,
    stdout: "",
    stderr:
      "REA Antigravity plugin version pin does not match its installed rea-agents package; reinstall the plugin.\n",
  });
});

it("reports how to repair an unbuilt plugin without PLUGIN_DATA", async () => {
  const { root, entry } = await pluginFixture(
    'process.stdout.write("unexpected");',
  );
  await rm(join(root, "dist"), { recursive: true, force: true });
  const { child, closed } = start(entry, root, ["7.0.0"], {
    PLUGIN_ROOT: root,
    PLUGIN_DATA: undefined,
  });
  child.stdin.end();
  expect(await closed).toEqual({
    code: 1,
    stdout: "",
    stderr:
      "REA Antigravity plugin runtime is missing; reinstall the plugin with PLUGIN_DATA configured, or run npm ci && npm run build:cached in a source checkout.\n",
  });
});
