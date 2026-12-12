#!/usr/bin/env node

import { spawn } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve, win32 } from "node:path";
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
    (await isRegularFile(mainModulePath)) &&
    (await isRegularFile(cliEntryPath));

  if (manifest.version !== expectedVersion) {
    return { status: "mismatch", hasBuiltRuntime };
  }
  if (!hasBuiltRuntime) return { status: "unbuilt" };
  return { status: "ready", cliEntryPath };
}

async function isRegularFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function pathEntries(environment = process.env) {
  const raw = environment.PATH ?? environment.Path ?? "";
  return raw
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"+|"+$/gu, ""))
    .filter((entry) => entry.length > 0);
}

function npmCliCandidatesForDir(directory) {
  return [
    join(directory, "node_modules", "npm", "bin", "npm-cli.js"),
    resolve(directory, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
}

async function findNpmCli(environment = process.env) {
  for (const candidate of npmCliCandidatesForDir(dirname(process.execPath))) {
    if (await isRegularFile(candidate)) return candidate;
  }
  for (const entry of pathEntries(environment)) {
    for (const candidate of npmCliCandidatesForDir(entry)) {
      if (await isRegularFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function windowsNpmFileNames(environment = process.env) {
  const rawExt =
    environment.PATHEXT ?? environment.Pathext ?? ".COM;.EXE;.BAT;.CMD";
  const allowed = new Set([".com", ".exe", ".bat", ".cmd"]);
  const names = [];
  for (const extension of rawExt.split(";")) {
    const lower = extension.trim().toLowerCase();
    if (allowed.has(lower)) names.push(`npm${lower}`);
  }
  if (!names.includes("npm.cmd")) names.push("npm.cmd");
  return names;
}

async function findWindowsNpmCommand(environment = process.env) {
  const fileNames = windowsNpmFileNames(environment);
  for (const directory of pathEntries(environment)) {
    for (const fileName of fileNames) {
      const candidate = win32.join(directory, fileName);
      if (await isRegularFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function isWindowsBatchFile(command) {
  return /\.(?:bat|cmd)$/iu.test(command);
}

function hasPercentExpansion(value) {
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== "%") continue;
    const next = value.indexOf("%", index + 1);
    if (next === -1) return false;
    if (next > index + 1) return true;
  }
  return false;
}

function quoteWindowsBatchToken(value) {
  if (
    value.length === 0 ||
    value.includes("\0") ||
    value.includes("\r") ||
    value.includes("\n") ||
    value.includes('"') ||
    hasPercentExpansion(value)
  ) {
    throw new Error(
      `Unsupported character in Windows batch invocation argument: ${value}`,
    );
  }
  return `"${value}"`;
}

function resolveWindowsComSpec(environment = process.env) {
  const systemRoot = environment.SYSTEMROOT ?? environment.SystemRoot;
  const comSpec =
    environment.COMSPEC ??
    environment.ComSpec ??
    (systemRoot === undefined
      ? "C:\\Windows\\System32\\cmd.exe"
      : win32.join(systemRoot, "System32", "cmd.exe"));
  if (
    !win32.isAbsolute(comSpec) ||
    win32.basename(comSpec).toLowerCase() !== "cmd.exe"
  ) {
    throw new Error("Windows ComSpec must be an absolute cmd.exe path.");
  }
  return comSpec;
}

function buildWindowsBatchInvocation(
  batchPath,
  npmArgs,
  environment = process.env,
) {
  const joined = [batchPath, ...npmArgs].map(quoteWindowsBatchToken).join(" ");
  if (hasPercentExpansion(joined)) {
    throw new Error(
      "Windows batch command line cannot span percent environment variables.",
    );
  }
  return {
    command: resolveWindowsComSpec(environment),
    args: ["/d", "/e:on", "/v:off", "/s", "/c", `"${joined}"`],
    windowsVerbatimArguments: true,
  };
}

async function resolveNpmInvocation(npmArgs, environment = process.env) {
  const npmCli = await findNpmCli(environment);
  if (npmCli !== undefined) {
    return {
      command: process.execPath,
      args: [npmCli, ...npmArgs],
      windowsVerbatimArguments: false,
    };
  }
  if (process.platform === "win32") {
    const resolved = await findWindowsNpmCommand(environment);
    if (resolved === undefined) {
      throw new Error(
        `Unable to locate npm on PATH (from ${basename(process.execPath)}) to install REA runtime.`,
      );
    }
    if (isWindowsBatchFile(resolved)) {
      return buildWindowsBatchInvocation(resolved, npmArgs, environment);
    }
    return {
      command: resolved,
      args: npmArgs,
      windowsVerbatimArguments: false,
    };
  }
  return {
    command: "npm",
    args: npmArgs,
    windowsVerbatimArguments: false,
  };
}

async function runNpmInstall(stagingDir, version) {
  await writeFile(
    join(stagingDir, "package.json"),
    '{\n  "name": "rea-antigravity-plugin-runtime",\n  "private": true\n}\n',
    "utf8",
  );
  const npmArgs = [
    "install",
    "--prefix",
    stagingDir,
    "--no-save",
    "--omit=dev",
    "--ignore-scripts",
    `rea-agents@${version}`,
  ];
  const invocation = await resolveNpmInvocation(npmArgs);
  process.stderr.write(
    `REA Antigravity plugin installing rea-agents@${version} into staging...\n`,
  );

  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd: stagingDir,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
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

  await rm(join(stagingDir, "package-lock.json"), { force: true }).catch(
    () => {},
  );
}

async function promoteStagedRuntime(
  stagingDir,
  runtimesRoot,
  versionRuntimeDir,
  version,
) {
  try {
    await rename(stagingDir, versionRuntimeDir);
    return;
  } catch {
    // Another launcher or an incomplete prior directory may already occupy target.
  }

  const targetPackage = join(versionRuntimeDir, "node_modules", "rea-agents");
  if ((await resolvePackageEntry(targetPackage, version)).status === "ready") {
    return;
  }

  const displacedDir = join(
    runtimesRoot,
    `.incomplete-${version}-${process.pid}-${Date.now()}`,
  );
  try {
    await rename(versionRuntimeDir, displacedDir);
    await rm(displacedDir, { recursive: true, force: true }).catch(() => {});
  } catch (cause) {
    if (cause?.code !== "ENOENT") {
      if (
        (await resolvePackageEntry(targetPackage, version)).status === "ready"
      )
        return;
      throw cause;
    }
  }

  try {
    await rename(stagingDir, versionRuntimeDir);
  } catch (cause) {
    if (
      (await resolvePackageEntry(targetPackage, version)).status === "ready"
    ) {
      return;
    }
    throw cause;
  }
}

async function installPinnedRuntime(runtimesRoot, versionRuntimeDir, version) {
  await mkdir(runtimesRoot, { recursive: true });
  const stagingDir = await mkdtemp(join(runtimesRoot, `.staging-${version}-`));
  try {
    await runNpmInstall(stagingDir, version);
    const stagedPackage = join(stagingDir, "node_modules", "rea-agents");
    const stagedCheck = await resolvePackageEntry(stagedPackage, version);
    if (stagedCheck.status !== "ready") {
      throw new Error(
        `REA Antigravity plugin failed to prepare rea-agents@${version} in staging.`,
      );
    }
    await promoteStagedRuntime(
      stagingDir,
      runtimesRoot,
      versionRuntimeDir,
      version,
    );
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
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

  const runtimesRoot = join(pluginData, "runtimes");
  const versionRuntimeDir = join(runtimesRoot, version);
  const dataRuntimePackage = join(
    versionRuntimeDir,
    "node_modules",
    "rea-agents",
  );
  let dataCheck = await resolvePackageEntry(dataRuntimePackage, version);
  if (dataCheck.status !== "ready") {
    await installPinnedRuntime(runtimesRoot, versionRuntimeDir, version);
    dataCheck = await resolvePackageEntry(dataRuntimePackage, version);
  }

  if (dataCheck.status !== "ready") {
    throw new Error(
      `REA Antigravity plugin failed to prepare rea-agents@${version} in ${versionRuntimeDir}.`,
    );
  }
  return runEntry(dataCheck.cliEntryPath);
}

async function runEntry(entryPath) {
  // Confirm executable accessibility before dynamic import so errors are uniform.
  await access(entryPath);
  process.argv = [process.execPath, entryPath, "mcp"];
  await import(pathToFileURL(entryPath).href);
}
