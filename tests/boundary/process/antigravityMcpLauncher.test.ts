import { spawn } from "node:child_process";
import {
  copyFile,
  link,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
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

const linkOrCopyExecutable = async (source: string, destination: string) => {
  try {
    await link(source, destination);
  } catch {
    await copyFile(source, destination);
  }
};

const writeFakeNpm = async (
  workspace: string,
  options: { readonly delayMs?: number; readonly fail?: boolean } = {},
) => {
  const binDir = join(workspace, "npm bin with spaces");
  await mkdir(binDir, { recursive: true });
  const fakeScript = join(workspace, "fake-npm.mjs");
  const isolatedNodeDir = join(workspace, "isolated node bin");
  await mkdir(isolatedNodeDir, { recursive: true });
  const isolatedNode = join(isolatedNodeDir, basename(process.execPath));
  await linkOrCopyExecutable(process.execPath, isolatedNode);

  await writeFile(
    fakeScript,
    `
    import { mkdir, writeFile } from "node:fs/promises";
    import { join } from "node:path";

    const args = process.argv.slice(2);
    const prefixIndex = args.indexOf("--prefix");
    if (prefixIndex === -1 || prefixIndex + 1 >= args.length) {
      process.stderr.write("Missing --prefix argument: " + JSON.stringify(args) + "\\n");
      process.exit(2);
    }
    const prefixDir = args[prefixIndex + 1];
    const pkgSpec = args.at(-1) ?? "";
    const version = pkgSpec.replace(/^rea-agents@/, "");
    ${options.delayMs ? `await new Promise((r) => setTimeout(r, ${options.delayMs}));` : ""}
    ${options.fail ? 'process.stderr.write("simulated install error\\n"); process.exit(1);' : ""}

    const pkgRoot = join(prefixDir, "node_modules", "rea-agents");
    await mkdir(join(pkgRoot, "dist/mcp"), { recursive: true });
    await mkdir(join(pkgRoot, "scripts"), { recursive: true });
    await writeFile(
      join(pkgRoot, "package.json"),
      JSON.stringify({ name: "rea-agents", version, type: "module" }),
    );
    await writeFile(join(pkgRoot, "dist/mcp/main.js"), "");
    await writeFile(join(pkgRoot, "package-lock.json"), "{}");
    await writeFile(
      join(pkgRoot, "scripts/rea.mjs"),
      [
        "process.stderr.write(JSON.stringify({",
        "  args: process.argv.slice(2),",
        "  installedRoot: process.env.PLUGIN_DATA,",
        "  prefixSeenByNpm: " + JSON.stringify(prefixDir) + ",",
        "}));",
        "process.stdin.pipe(process.stdout);",
        "process.stdin.on('end', () => { process.exitCode = 0; });",
      ].join("\\n"),
    );
    `,
    "utf8",
  );

  if (process.platform === "win32") {
    await writeFile(
      join(binDir, "npm.cmd"),
      `@echo off\r\n"${isolatedNode}" "${fakeScript}" %*\r\n`,
      "utf8",
    );
  } else {
    await writeFile(
      join(binDir, "npm"),
      `#!/bin/sh\nexec "${isolatedNode}" "${fakeScript}" "$@"\n`,
      { mode: 0o755 },
    );
  }
  return { binDir, isolatedNode };
};

const start = (
  entry: string,
  cwd: string,
  args = ["7.0.0"],
  env: Record<string, string | undefined> = {},
  nodeExecutable = process.execPath,
) => {
  const mergedEnv = { ...process.env, ...env };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete mergedEnv[key];
  }
  const child = spawn(nodeExecutable, [entry, ...args], {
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

it("resolves a cached versioned runtime inside PLUGIN_DATA when plugin root has no dist build", async () => {
  const { workspace, root, entry } = await pluginFixture(
    'process.stdout.write("unexpected root");',
  );
  await rm(join(root, "dist"), { recursive: true, force: true });
  const pluginData = join(workspace, "plugin data with spaces");
  const cachedPackage = join(
    pluginData,
    "runtimes/7.0.0/node_modules/rea-agents",
  );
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

it("installs into a versioned staged directory via PATH npm fallback with spaces and special characters", async () => {
  const { workspace, root, entry } = await pluginFixture(
    'process.stdout.write("unexpected root");',
  );
  await rm(join(root, "dist"), { recursive: true, force: true });
  const { binDir, isolatedNode } = await writeFakeNpm(workspace);
  const pluginData = join(
    workspace,
    process.platform === "win32"
      ? "plugin data & spaces"
      : "plugin data with spaces",
  );

  // Preserve an active 6.9.0 runtime to verify versioned directory isolation.
  const olderMarker = join(
    pluginData,
    "runtimes/6.9.0/node_modules/rea-agents/sentinel.txt",
  );
  await mkdir(join(pluginData, "runtimes/6.9.0/node_modules/rea-agents"), {
    recursive: true,
  });
  await writeFile(olderMarker, "active-6.9.0");

  const { child, closed } = start(
    entry,
    root,
    ["7.0.0"],
    {
      PLUGIN_ROOT: root,
      PLUGIN_DATA: pluginData,
      PATH: binDir,
      Path: binDir,
    },
    isolatedNode,
  );
  child.stdin.end('{"jsonrpc":"2.0","id":3}\n');
  const result = await closed;
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe('{"jsonrpc":"2.0","id":3}\n');
  expect(await readFile(olderMarker, "utf8")).toBe("active-6.9.0");

  const runtimesEntries = await readdir(join(pluginData, "runtimes"));
  expect(runtimesEntries.sort()).toEqual(["6.9.0", "7.0.0"]);
});

it("handles concurrent unpopulated PLUGIN_DATA installs cleanly via staging directories", async () => {
  const { workspace, root, entry } = await pluginFixture(
    'process.stdout.write("unexpected root");',
  );
  await rm(join(root, "dist"), { recursive: true, force: true });
  const { binDir, isolatedNode } = await writeFakeNpm(workspace, {
    delayMs: 120,
  });
  const pluginData = join(workspace, "concurrent plugin data");
  const env = {
    PLUGIN_ROOT: root,
    PLUGIN_DATA: pluginData,
    PATH: binDir,
    Path: binDir,
  };

  const first = start(entry, root, ["7.0.0"], env, isolatedNode);
  const second = start(entry, root, ["7.0.0"], env, isolatedNode);
  first.child.stdin.end('{"jsonrpc":"2.0","id":4}\n');
  second.child.stdin.end('{"jsonrpc":"2.0","id":5}\n');

  const [firstResult, secondResult] = await Promise.all([
    first.closed,
    second.closed,
  ]);
  expect(firstResult.code, firstResult.stderr).toBe(0);
  expect(secondResult.code, secondResult.stderr).toBe(0);
  expect(firstResult.stdout).toBe('{"jsonrpc":"2.0","id":4}\n');
  expect(secondResult.stdout).toBe('{"jsonrpc":"2.0","id":5}\n');
  expect(await readdir(join(pluginData, "runtimes"))).toEqual(["7.0.0"]);
});

it("cleans staging directories when npm install fails without exposing partial runtimes", async () => {
  const { workspace, root, entry } = await pluginFixture(
    'process.stdout.write("unexpected root");',
  );
  await rm(join(root, "dist"), { recursive: true, force: true });
  const { binDir, isolatedNode } = await writeFakeNpm(workspace, {
    fail: true,
  });
  const pluginData = join(workspace, "failed plugin data");

  const { child, closed } = start(
    entry,
    root,
    ["7.0.0"],
    {
      PLUGIN_ROOT: root,
      PLUGIN_DATA: pluginData,
      PATH: binDir,
      Path: binDir,
    },
    isolatedNode,
  );
  child.stdin.end();
  const result = await closed;
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("npm install for rea-agents@7.0.0 exited");
  expect(await readdir(join(pluginData, "runtimes"))).toEqual([]);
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
