#!/usr/bin/env node

import { spawn } from "node:child_process";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const arguments_ = process.argv.slice(2);
const requestedVersion = arguments_[0];

if (
  arguments_.length !== 1 ||
  typeof requestedVersion !== "string" ||
  !SEMVER_PATTERN.test(requestedVersion)
) {
  process.stderr.write(
    "REA Antigravity plugin requires one exact rea-agents@VERSION pin.\n",
  );
  process.exitCode = 1;
} else {
  await launch(requestedVersion).catch((cause) => {
    process.stderr.write(
      `${cause instanceof Error ? cause.message : String(cause)}\n`,
    );
    process.exitCode = 1;
  });
}

async function resolvePackageEntry(packageRoot, expectedVersion) {
  const packageJsonPath = join(packageRoot, "package.json");
  let manifest;
  try {
    manifest = JSON.parse(await readFile(packageJsonPath, "utf8"));
  } catch {
    return { status: "missing" };
  }
  if (manifest?.name !== "rea-agents") return { status: "missing" };

  const mainModulePath = join(packageRoot, "dist/mcp/main.js");
  const cliEntryPath = join(packageRoot, "scripts/rea.mjs");
  const hasBuiltRuntime =
    (await exists(mainModulePath)) && (await exists(cliEntryPath));

  if (manifest.version !== expectedVersion) {
    return { status: "mismatch", hasBuiltRuntime };
  }
  if (!hasBuiltRuntime) return { status: "unbuilt" };
  return { status: "ready", cliEntryPath };
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function findNpmCli() {
  const execDir = dirname(process.execPath);
  const candidates = [
    join(execDir, "node_modules", "npm", "bin", "npm-cli.js"),
    resolve(execDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

async function installPinnedRuntime(runtimeDir, version) {
  await mkdir(runtimeDir, { recursive: true });
  const npmArgs = [
    "install",
    "--prefix",
    runtimeDir,
    "--no-save",
    "--omit=dev",
    "--ignore-scripts",
    `rea-agents@${version}`,
  ];
  const npmCli = await findNpmCli();
  const isWindows = process.platform === "win32";
  const command = npmCli ? process.execPath : isWindows ? "npm.cmd" : "npm";
  const commandArgs = npmCli ? [npmCli, ...npmArgs] : npmArgs;
  const stagingPackageJson = join(runtimeDir, "package.json");
  if (!(await exists(stagingPackageJson))) {
    await writeFile(
      stagingPackageJson,
      '{\n  "name": "rea-antigravity-plugin-runtime",\n  "private": true\n}\n',
      "utf8",
    );
  }

  process.stderr.write(
    `REA Antigravity plugin installing rea-agents@${version} into ${runtimeDir}...\n`,
  );

  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, commandArgs, {
      cwd: runtimeDir,
      shell: npmCli === undefined && isWindows,
      // Keep stdout strictly reserved for MCP JSON-RPC framing.
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout?.on("data", (chunk) => process.stderr.write(chunk));
    child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
    child.once("error", rejectPromise);
    child.once("close", (code, signal) => {
      if (code === 0) resolvePromise();
      else
        rejectPromise(
          new Error(
            `npm install for rea-agents@${version} exited with ${signal ?? `code ${code}`}.`,
          ),
        );
    });
  });

  // Clean up transient lockfile if npm created one while staging.
  await rm(join(runtimeDir, "package-lock.json"), { force: true }).catch(
    () => {},
  );
}

async function launch(version) {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const pluginRoot = process.env.PLUGIN_ROOT
    ? resolve(process.env.PLUGIN_ROOT)
    : resolve(scriptDir, "..");
  const pluginData = process.env.PLUGIN_DATA
    ? resolve(process.env.PLUGIN_DATA)
    : undefined;

  const rootCheck = await resolvePackageEntry(pluginRoot, version);
  if (rootCheck.status === "ready") {
    return runEntry(rootCheck.cliEntryPath);
  }
  if (
    rootCheck.status === "mismatch" &&
    rootCheck.hasBuiltRuntime &&
    pluginData === undefined
  ) {
    throw new Error(
      "REA Antigravity plugin version pin does not match its installed rea-agents package; reinstall the plugin.",
    );
  }

  const bundledRuntimePackage = join(
    pluginRoot,
    "runtime",
    "node_modules",
    "rea-agents",
  );
  const bundledCheck = await resolvePackageEntry(
    bundledRuntimePackage,
    version,
  );
  if (bundledCheck.status === "ready") {
    return runEntry(bundledCheck.cliEntryPath);
  }

  if (pluginData === undefined) {
    throw new Error(
      "REA Antigravity plugin runtime is missing; reinstall the plugin with PLUGIN_DATA configured, or run npm ci && npm run build:cached in a source checkout.",
    );
  }

  const dataRuntimeDir = join(pluginData, "runtime");
  const dataRuntimePackage = join(dataRuntimeDir, "node_modules", "rea-agents");
  let dataCheck = await resolvePackageEntry(dataRuntimePackage, version);
  if (dataCheck.status !== "ready") {
    await installPinnedRuntime(dataRuntimeDir, version);
    dataCheck = await resolvePackageEntry(dataRuntimePackage, version);
  }

  if (dataCheck.status !== "ready") {
    throw new Error(
      `REA Antigravity plugin failed to prepare rea-agents@${version} in ${dataRuntimeDir}.`,
    );
  }
  return runEntry(dataCheck.cliEntryPath);
}

async function runEntry(entryPath) {
  process.argv = [process.execPath, entryPath, "mcp"];
  await import(pathToFileURL(entryPath).href);
}
