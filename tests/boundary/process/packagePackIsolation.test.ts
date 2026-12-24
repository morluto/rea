import { execFile } from "node:child_process";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const execFileAsync = promisify(execFile);
const packerUrl = pathToFileURL(
  resolve("scripts/verify-package-pack.mjs"),
).href;

async function checkPackIsolation({
  name,
  mcpName,
  expectedFailure,
  extractPlugin,
  runnerOS,
}: {
  name: string;
  mcpName: string;
  expectedFailure: string;
  extractPlugin: boolean;
  runnerOS: string;
}) {
  const testRoot = await createTestTempDirectory("rea-pack-isolation-");
  const packageRoot = join(testRoot, "source");
  const workspace = join(testRoot, "workspace");
  const npmCache = join(testRoot, "npm-cache");
  const archiveName = `${name}-6.0.0.tgz`;
  const archivePath = join(packageRoot, archiveName);
  const sentinel = Buffer.from("caller-owned archive\n");
  await Promise.all([mkdir(packageRoot), mkdir(workspace), mkdir(npmCache)]);
  await mkdir(join(packageRoot, "dist"));
  await Promise.all([
    writeFile(join(packageRoot, "dist", "main.js"), "staged runtime"),
    writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({
        name,
        version: "6.0.0",
        mcpName,
        scripts: { prepack: "node prepack.cjs" },
        bin: { rea: "scripts/rea.mjs", "rea-agents": "scripts/rea.mjs" },
        dependencies: {},
      }),
    ),
    writeFile(
      join(packageRoot, "package-lock.json"),
      JSON.stringify({
        name,
        version: "6.0.0",
        lockfileVersion: 3,
        packages: {
          "": { name, version: "6.0.0", dependencies: {} },
        },
      }),
    ),
    writeFile(
      join(packageRoot, "prepack.cjs"),
      `const assert = require("node:assert/strict");
const staged = Object.hasOwn(require("./package.json"), "bundleDependencies");
const mac = process.env.RUNNER_OS === "macOS";
assert.equal(process.env.NODE_OPTIONS, staged && mac
  ? "--max-semi-space-size=16 --max-old-space-size=1024"
  : "--max-old-space-size=1024");
assert.equal(process.env.UV_THREADPOOL_SIZE, "2");`,
    ),
    writeFile(archivePath, sentinel),
    writeFile(join(packageRoot, "payload.txt"), "from the packed plugin"),
  ]);
  const packageContentsBefore = (await readdir(packageRoot)).sort();
  const commandsUrl = pathToFileURL(
    resolve("scripts/lib/verify-package-commands.mjs"),
  ).href;
  const cleanupUrl = pathToFileURL(
    resolve("scripts/lib/verifier-cleanup.mjs"),
  ).href;
  const harness = `
import { rm, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createPackageVerifierCommands } from ${JSON.stringify(commandsUrl)};
import { withVerifierCleanup } from ${JSON.stringify(cleanupUrl)};
const workspace = ${JSON.stringify(workspace)};
const extractPlugin = ${JSON.stringify(extractPlugin)};
const scratch = { path: workspace, close: () => rm(workspace, { recursive: true, force: true }) };
let commands;
let failure;
await withVerifierCleanup(async () => {
commands = await createPackageVerifierCommands({ workspace: scratch });
try {
  const { verifyPackagePack } = await import(${JSON.stringify(packerUrl)});
  await verifyPackagePack({ root: ${JSON.stringify(packageRoot)}, workspace, commands, extractPlugin });
} catch (cause) {
  if (!(cause instanceof Error) || cause.message !== ${JSON.stringify(expectedFailure)}) throw cause;
  failure = cause.message;
  const plugin = join(workspace, "extracted-plugin", "package");
  const metadata = join(workspace, "packed-metadata", "package");
  if (extractPlugin) {
    assert.equal(await readFile(join(plugin, "payload.txt"), "utf8"), "from the packed plugin");
    assert.equal(await readFile(join(plugin, "dist", "main.js"), "utf8"), "staged runtime");
    await assert.rejects(readdir(metadata), { code: "ENOENT" });
  } else {
    const files = await readdir(metadata);
    assert.equal(files.includes("payload.txt"), false);
    assert.equal(files.includes("dist"), false);
    await assert.rejects(readdir(plugin), { code: "ENOENT" });
  }
}
}, [() => commands === undefined ? scratch.close() : commands.close()]);
if (failure !== ${JSON.stringify(expectedFailure)}) throw new Error("Expected package metadata validation to fail after packing");
process.stdout.write(JSON.stringify({ failure }));
`;
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--input-type=module", "--eval", harness],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        npm_config_cache: npmCache,
        GITHUB_ACTIONS: "true",
        RUNNER_OS: runnerOS,
        RUNNER_ARCH: "X64",
        NODE_OPTIONS: "--max-old-space-size=1024",
        UV_THREADPOOL_SIZE: "2",
        npm_config_allow_scripts: "rea-test-control",
        TEMP: npmCache,
        TMP: npmCache,
        TMPDIR: npmCache,
      },
      maxBuffer: 1_024 * 1_024,
    },
  );

  expect(JSON.parse(stdout)).toEqual({ failure: expectedFailure });
  expect((await readdir(packageRoot)).sort()).toEqual(packageContentsBefore);
  expect(Buffer.compare(await readFile(archivePath), sentinel)).toBe(0);
  await expect(access(workspace)).rejects.toMatchObject({ code: "ENOENT" });
}

it.each([
  {
    name: "rea-agents",
    mcpName: "invalid-owner",
    extractPlugin: true,
    runnerOS: "macOS",
    expectedFailure: "package did not retain its MCP Registry ownership marker",
  },
  {
    name: "unexpected-package",
    mcpName: "io.github.morluto/rea",
    extractPlugin: false,
    runnerOS: "Linux",
    expectedFailure: "Packed package name differs from the product identity",
  },
])(
  "isolates the archive and npm settings when validation rejects $name",
  checkPackIsolation,
);

it("scopes macOS staging workers to npm and retains both preparation failures", async () => {
  const workspace = await createTestTempDirectory("rea-pack-failure-");
  const harness = `
import assert from "node:assert/strict";
import { verifyPackagePack } from ${JSON.stringify(packerUrl)};
const installError = new Error("install failed");
let installWorkers;
const files = [{ path: "dist/missing-runtime-fixture.js" }];
await assert.rejects(verifyPackagePack({
  root: process.cwd(),
  workspace: ${JSON.stringify(workspace)},
  commands: {
    execNpm: async () => ({ stdout: JSON.stringify([{ files }]) }),
    installWithoutScripts: async (_operation, _args, options) => {
      installWorkers = (options.env ?? process.env).UV_THREADPOOL_SIZE;
      throw installError;
    },
  },
}), (error) => {
  assert(error instanceof AggregateError);
  assert.equal(error.errors.length, 2);
  assert(error.errors.includes(installError));
  assert(error.errors.some((cause) => cause.code === "ENOENT" && cause.syscall === "copyfile"));
  return true;
});
assert.equal(installWorkers, "4");
assert.equal(process.env.UV_THREADPOOL_SIZE, "2");
`;
  await execFileAsync(
    process.execPath,
    ["--input-type=module", "--eval", harness],
    {
      env: {
        ...process.env,
        GITHUB_ACTIONS: "true",
        RUNNER_OS: "macOS",
        UV_THREADPOOL_SIZE: "2",
      },
    },
  );
});
