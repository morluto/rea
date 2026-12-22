import { execFile } from "node:child_process";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const execFileAsync = promisify(execFile);

async function checkPackIsolation({
  name,
  mcpName,
  expectedFailure,
  extractPlugin,
}: {
  name: string;
  mcpName: string;
  expectedFailure: string;
  extractPlugin: boolean;
}) {
  const testRoot = await createTestTempDirectory("rea-pack-isolation-");
  const packageRoot = join(testRoot, "source");
  const workspace = join(testRoot, "workspace");
  const npmCache = join(testRoot, "npm-cache");
  const archiveName = `${name}-6.0.0.tgz`;
  const archivePath = join(packageRoot, archiveName);
  const sentinel = Buffer.from("caller-owned archive\n");
  await Promise.all([mkdir(packageRoot), mkdir(workspace), mkdir(npmCache)]);
  await Promise.all([
    writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({
        name,
        version: "6.0.0",
        mcpName,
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
    writeFile(archivePath, sentinel),
    writeFile(join(packageRoot, "payload.txt"), "from the packed plugin"),
  ]);
  const packageContentsBefore = (await readdir(packageRoot)).sort();
  const packerUrl = pathToFileURL(
    resolve("scripts/verify-package-pack.mjs"),
  ).href;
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
    await assert.rejects(readdir(metadata), { code: "ENOENT" });
  } else {
    assert.equal((await readdir(metadata)).includes("payload.txt"), false);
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
    expectedFailure: "package did not retain its MCP Registry ownership marker",
  },
  {
    name: "unexpected-package",
    mcpName: "io.github.morluto/rea",
    extractPlugin: false,
    expectedFailure: "Packed package name differs from the product identity",
  },
])("isolates the archive when validation rejects $name", checkPackIsolation);
