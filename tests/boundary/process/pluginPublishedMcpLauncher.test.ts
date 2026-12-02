import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/server";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  hostCacheIdentity,
  INSTALL_CACHE_FORMAT as installCacheFormat,
  registryCacheIdentity,
} from "../../../scripts/lib/plugin-cache-identity.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { processHasStopped } from "../../support/process/observePosixProcess.js";
import { removeTestWorkspace } from "../../support/workspace/workspaceFixture.js";

/** Bound for launcher teardown to cancel an owned installer before force-kill. */
const LAUNCHER_TEARDOWN_GRACE_MS = 2_000;

const launcher = fileURLToPath(
  new URL(
    "../../../scripts/plugin-published-mcp-launcher.mjs",
    import.meta.url,
  ),
);

const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
const READY_MARKER = ".rea-plugin-ready";
const CLEANUP_OWNER = ".rea-plugin-cleanup-owner";
const nodeModuleAbi = process.versions.modules;

/** Mirrors scripts/plugin-published-mcp-launcher.mjs encodeCleanupOwner(). */
const encodeCleanupOwner = (record: {
  pid: number;
  path: string;
  kind?: string;
  host?: string;
}) => `${JSON.stringify(record)}\n`;

const cacheRootFor = (temporaryRoot: string) =>
  join(
    temporaryRoot,
    uid === undefined ? "rea-plugin-mcp" : `rea-plugin-mcp-${uid}`,
  );

/** Mirrors scripts/plugin-published-mcp-launcher.mjs linuxLibcFamily(). */
const linuxLibcFamilyFor = () => {
  try {
    const report = process.report?.getReport?.() as
      | {
          header?: { glibcVersionRuntime?: string };
          sharedObjects?: unknown[];
        }
      | undefined;
    if (typeof report?.header?.glibcVersionRuntime === "string") return "gnu";
    const shared = report?.sharedObjects;
    if (
      Array.isArray(shared) &&
      shared.some((path) => /musl/iu.test(String(path)))
    )
      return "musl";
  } catch {
    // Match the launcher's unknown fallback when the report is unavailable.
  }
  return "unknown";
};

const nativeRuntimeTargetFor = () =>
  process.platform === "linux" ? linuxLibcFamilyFor() : "native";

const hostInstallIdentityFor = () => hostCacheIdentity(hostname());
const defaultRegistry = "https://registry.npmjs.org/";

const installKeyFor = (version: string, registry = defaultRegistry) =>
  [
    version,
    process.platform,
    nativeRuntimeTargetFor(),
    process.arch,
    `abi${nodeModuleAbi}`,
    `fmt${installCacheFormat}`,
    registryCacheIdentity(registry),
    hostInstallIdentityFor(),
  ].join("-");

const installPrefix = (
  version: string,
  temporaryRoot: string,
  registry = defaultRegistry,
) => join(cacheRootFor(temporaryRoot), installKeyFor(version, registry));

const lockPathFor = (version: string, temporaryRoot: string) =>
  join(cacheRootFor(temporaryRoot), `${installKeyFor(version)}.lock`);

const stagingNamePattern = (version: string) =>
  new RegExp(`^${installKeyFor(version)}\\.staging-\\d+$`, "u");

/** sockaddr_un.sun_path usable bytes; matches the launcher platform split. */
const posixLeaseSocketPathLimit = process.platform === "darwin" ? 103 : 107;

/** mkdtemp appends this many random characters to its prefix. */
const mkdtempRandomSuffixLength = 6;

/**
 * Short /tmp cache parent whose complete preferred lease socket path stays
 * within `maxSocketBytes`. Sized from the full pathname so macOS
 * `/private/tmp` and multi-digit UIDs still fit Darwin's 103-byte sun_path.
 */
const createSunPathSafeCacheParent = async (
  leaseDirectoryName: string,
  sampleSocketName: string,
  maxSocketBytes: number,
) => {
  const tmpBase = await realpath("/tmp");
  const socketBytesFor = (cacheParent: string) =>
    Buffer.byteLength(
      join(cacheRootFor(cacheParent), leaseDirectoryName, sampleSocketName),
      "utf8",
    );
  const overhead = socketBytesFor(tmpBase) - Buffer.byteLength(tmpBase, "utf8");
  const maxPrefixBytes =
    maxSocketBytes -
    overhead -
    Buffer.byteLength(tmpBase, "utf8") -
    1 -
    mkdtempRandomSuffixLength;
  if (maxPrefixBytes < 1) {
    throw new Error(
      `host UID leaves no sun_path-safe mkdtemp prefix under ${tmpBase} (need ≤ ${String(maxSocketBytes)} socket bytes)`,
    );
  }
  // Readable stem truncated to the computed budget (never pad longer).
  const stem = "rp-";
  const prefix = stem.slice(0, maxPrefixBytes);
  const physicalRoot = await realpath(await mkdtemp(join(tmpBase, prefix)));
  return { physicalRoot, socketBytesFor };
};

/**
 * Own the launcher cache under a createTestTempDirectory scope so
 * verify:test-temp-hygiene never sees a leftover rea-plugin-mcp-* root.
 * POSIX admits XDG_CACHE_HOME (preferred over TMPDIR for native mappings);
 * Windows admits LOCALAPPDATA (not shared TEMP) as the cache parent.
 */
const createLauncherTemp = async () => {
  const temporaryRoot = await createTestTempDirectory(
    "rea-published-mcp-cache-",
  );
  return {
    temporaryRoot,
    cacheRoot: cacheRootFor(temporaryRoot),
    env: {
      npm_config_registry: defaultRegistry,
      XDG_CACHE_HOME: temporaryRoot,
      TMPDIR: temporaryRoot,
      TEMP: temporaryRoot,
      TMP: temporaryRoot,
      LOCALAPPDATA: temporaryRoot,
    } satisfies NodeJS.ProcessEnv,
  };
};

const seedPublishedRuntime = async (
  version: string,
  runtime: string,
  temporaryRoot: string,
  registry = defaultRegistry,
) => {
  const prefix = installPrefix(version, temporaryRoot, registry);
  const entry = join(
    prefix,
    "node_modules",
    "rea-agents",
    "scripts",
    "rea.mjs",
  );
  await mkdir(dirname(entry), { recursive: true, mode: 0o700 });
  await mkdir(cacheRootFor(temporaryRoot), { recursive: true, mode: 0o700 });
  if (uid !== undefined) {
    await chmod(cacheRootFor(temporaryRoot), 0o700).catch(() => undefined);
    await chmod(prefix, 0o700);
  }
  await writeFile(entry, runtime, { mode: 0o600 });
  await writeFile(join(prefix, READY_MARKER), version, { mode: 0o600 });
  return entry;
};

const waitForClosed = (
  closed: Promise<unknown>,
  graceMs: number,
): Promise<boolean> =>
  Promise.race([
    closed.then(() => true),
    new Promise<boolean>((resolve) =>
      setTimeout(() => resolve(false), graceMs),
    ),
  ]);

/**
 * Force-stop a launcher and any detached installer tree it still parents.
 * stdin-EOF / SIGTERM normally cancel through runOwnedInstaller; this path is
 * only the bounded fallback when that ownership path does not finish.
 */
const forceStopLauncherTree = (child: ChildProcess) => {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    return;
  }
  // Detached npm leads its own process group; signal still-parented children
  // before SIGKILL so their groups do not outlive the launcher pipe.
  const listed = spawnSync("pgrep", ["-P", String(child.pid)], {
    encoding: "utf8",
  });
  if (listed.status === 0) {
    for (const line of listed.stdout.split("\n")) {
      const pid = Number.parseInt(line.trim(), 10);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Child already exited.
        }
      }
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Launcher already exited.
  }
};

const start = (
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string = env.TMPDIR ?? tmpdir(),
) => {
  const child = spawn(process.execPath, [launcher, ...args], {
    cwd,
    env: { npm_config_registry: defaultRegistry, ...env },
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
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) =>
      resolve({ code, signal, stdout, stderr }),
    );
  });
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      // Close stdin first so observeAcquisitionCancel stops a detached
      // installer before any forced kill can orphan it on the stderr pipe.
      try {
        if (child.stdin !== null && !child.stdin.destroyed) child.stdin.end();
      } catch {
        // Case may already have closed stdin.
      }
      if (await waitForClosed(closed, LAUNCHER_TEARDOWN_GRACE_MS)) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // Launcher already exited.
      }
      if (await waitForClosed(closed, LAUNCHER_TEARDOWN_GRACE_MS)) return;
      forceStopLauncherTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
    }
    await closed.catch(() => undefined);
  });
  return { child, closed };
};

const awaitStdoutChunk = (child: ChildProcess, label: string) =>
  new Promise<void>((resolve, reject) => {
    const stdout = child.stdout;
    if (stdout === null) {
      reject(new Error(`${label} has no stdout pipe`));
      return;
    }
    stdout.once("data", () => resolve());
    child.once("exit", (code) =>
      reject(new Error(`${label} exited before stdout: ${String(code)}`)),
    );
  });

const waitForFile = async (path: string) => {
  for (;;) {
    try {
      return await readFile(path, "utf8");
    } catch (cause) {
      if (
        cause === null ||
        typeof cause !== "object" ||
        !("code" in cause) ||
        cause.code !== "ENOENT"
      )
        throw cause;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
};

const waitForProcessExit = async (pid: number, label: string) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    // Signal 0 still succeeds for zombies; use the shared observer so Linux
    // containers without a reaping init do not treat a stopped fixture as live.
    if (await processHasStopped(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${label} ${String(pid)} remained running`);
};

it.each([["latest"], ["6.8.0&echo wrong"], ["6.8.0", "extra"], []])(
  "rejects a non-exact or extra version argument: %j",
  async (...versionArgs) => {
    const temp = await createLauncherTemp();
    const { child, closed } = start(versionArgs, {
      ...process.env,
      ...temp.env,
    });
    child.stdin.end();
    expect(await closed).toEqual({
      code: 1,
      signal: null,
      stdout: "",
      stderr: "REA plugin requires one exact rea-agents@VERSION pin.\n",
    });
  },
);

it("runs the published runtime in-process from the owner-private install prefix", async () => {
  const version = "6.8.0-published-inprocess";
  const temp = await createLauncherTemp();
  await seedPublishedRuntime(
    version,
    `
      process.stderr.write(JSON.stringify({
        pid: process.pid,
        args: process.argv.slice(2),
        cwd: process.cwd(),
        entry: process.argv[1],
      }));
      process.stdin.pipe(process.stdout);
      process.stdin.on("end", () => { process.exitCode = 7; });
    `,
    temp.temporaryRoot,
  );
  const caller = await createTestTempDirectory("rea-published-caller-");
  // Pin a failing npm entry so a missed ready marker cannot hit the registry.
  const bin = await createTestTempDirectory("rea-published-missing-npm-");
  const npmEntry = join(bin, "npm-cli.cjs");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
process.stderr.write("controlled npm install failure\\n");
process.exit(1);
`,
  );
  const child = spawn(process.execPath, [launcher, version], {
    cwd: caller,
    env: {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    },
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
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await closed;
  });
  child.stdin.end('{"jsonrpc":"2.0","id":1}\n');
  const result = await closed;
  expect(result).toMatchObject({
    code: 7,
    stdout: '{"jsonrpc":"2.0","id":1}\n',
  });
  const reported = JSON.parse(result.stderr) as {
    pid: number;
    args: string[];
    cwd: string;
    entry: string;
  };
  expect(reported.pid).toBe(child.pid);
  expect(reported.args).toEqual(["mcp"]);
  expect(reported.cwd).toBe(caller);
  expect(reported.entry).toBe(
    join(
      installPrefix(version, temp.temporaryRoot),
      "node_modules",
      "rea-agents",
      "scripts",
      "rea.mjs",
    ),
  );
  expect(installKeyFor(version)).toContain(process.platform);
  expect(installKeyFor(version)).toContain(nativeRuntimeTargetFor());
  expect(installKeyFor(version)).toContain(process.arch);
  expect(installKeyFor(version)).toContain(`abi${nodeModuleAbi}`);
  expect(installKeyFor(version)).toContain(`fmt${installCacheFormat}`);
  expect(installKeyFor(version)).toContain(hostInstallIdentityFor());
});

it("keeps distinct hostnames separate when their old sanitized names collided", () => {
  expect(hostCacheIdentity("BUILD-A")).toBe("build-a");
  expect(hostCacheIdentity("build+a")).not.toBe("build-a");
  expect(hostCacheIdentity("build+a")).not.toBe(hostCacheIdentity("build?a"));
});

it("selects the ready prefix by npm's configured registry and honors an environment override", async () => {
  const version = "6.8.0-published-registry";
  const temp = await createLauncherTemp();
  const first = "https://mirror.example.test/npm/";
  const second = "https://mirror.example.test/other/";
  const npmrc = join(temp.temporaryRoot, "npmrc");
  await writeFile(npmrc, `registry=${first}\n`);
  await seedPublishedRuntime(
    version,
    "process.stdout.write('from-npmrc');",
    temp.temporaryRoot,
    first,
  );
  await seedPublishedRuntime(
    version,
    "process.stdout.write('from-override');",
    temp.temporaryRoot,
    second,
  );
  const environment: NodeJS.ProcessEnv = { ...process.env, ...temp.env };
  for (const name of Object.keys(environment)) {
    if (name.toLowerCase() === "npm_config_registry") delete environment[name];
  }
  const configured = await start([version], {
    ...environment,
    npm_config_userconfig: npmrc,
    npm_config_registry: undefined,
  }).closed;
  expect(configured.code, configured.stderr).toBe(0);
  expect(configured.stdout).toBe("from-npmrc");
  const overridden = await start([version], {
    ...environment,
    npm_config_userconfig: npmrc,
    npm_config_registry:
      "https://fixture:placeholder@mirror.example.test/other/",
  }).closed;
  expect(overridden.code, overridden.stderr).toBe(0);
  expect(overridden.stdout).toBe("from-override");
  expect(await readdir(temp.cacheRoot)).toEqual(
    expect.arrayContaining([
      installKeyFor(version, first),
      installKeyFor(version, second),
    ]),
  );
  expect(
    registryCacheIdentity(
      "https://fixture:placeholder@mirror.example.test/other/",
    ),
  ).toBe(registryCacheIdentity(second));
});

it("keeps query-routed registries distinct without leaking credentials", () => {
  const tenantA = "https://mirror.example.test/npm/?tenant=a";
  const tenantB = "https://mirror.example.test/npm/?tenant=b";
  const credentialed =
    "https://fixture:placeholder@mirror.example.test/npm/?tenant=a&token=placeholder";
  const credentialedOther =
    "https://fixture:placeholder@mirror.example.test/npm/?tenant=a&token=other";
  expect(registryCacheIdentity(tenantA)).not.toBe(
    registryCacheIdentity(tenantB),
  );
  // Credential query values select different private package views; do not
  // collapse them onto the credential-free routing identity.
  expect(registryCacheIdentity(credentialed)).not.toBe(
    registryCacheIdentity(tenantA),
  );
  expect(registryCacheIdentity(credentialed)).not.toBe(
    registryCacheIdentity(credentialedOther),
  );
  const identity = registryCacheIdentity(credentialed);
  expect(identity).toMatch(/^reg[0-9a-f]{24}$/u);
  expect(identity).not.toContain("placeholder");
  expect(identity).not.toContain("tenant");
  expect(identity).not.toContain("fixture");
  expect(identity).not.toContain("other");
  expect(identity).not.toContain("token");
});

it.skipIf(process.platform === "win32")(
  "stops npm and releases the install lease after the launcher is force-stopped",
  async () => {
    const version = "6.8.0-published-owner-exit";
    const temp = await createLauncherTemp();
    const npmEntry = join(temp.temporaryRoot, "npm-cli.cjs");
    const started = join(temp.temporaryRoot, "npm-started");
    await writeFile(
      npmEntry,
      `const { writeFileSync } = require("node:fs");
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(started)}, String(process.pid));
setInterval(() => {}, 10_000);
`,
    );
    const launch = start([version], {
      ...process.env,
      ...temp.env,
      npm_execpath: npmEntry,
    });
    const npmPid = Number(await waitForFile(started));
    onTestFinished(async () => {
      if (!(await processHasStopped(npmPid))) process.kill(npmPid, "SIGKILL");
    });
    launch.child.kill("SIGKILL");
    expect(await waitForClosed(launch.closed, 5_000)).toBe(true);
    expect((await launch.closed).signal).toBe("SIGKILL");
    await expect.poll(() => processHasStopped(npmPid)).toBe(true);
    expect(await readdir(temp.cacheRoot)).toContainEqual(
      expect.stringMatching(stagingNamePattern(version)),
    );
    await seedPublishedRuntime(
      version,
      "process.stdout.write('recovered');",
      temp.temporaryRoot,
    );
    const restarted = await start([version], { ...process.env, ...temp.env })
      .closed;
    expect(restarted.code, restarted.stderr).toBe(0);
    expect(restarted.stdout).toBe("recovered");
    expect(await readdir(temp.cacheRoot)).not.toContainEqual(
      expect.stringMatching(stagingNamePattern(version)),
    );
  },
);

it("leaves another host's supervised staging alone on a shared cache", async () => {
  const version = "6.8.0-published-foreign-staging";
  const temp = await createLauncherTemp();
  await seedPublishedRuntime(
    version,
    "process.stdout.write('local');",
    temp.temporaryRoot,
  );
  const staging = join(
    temp.cacheRoot,
    `${installKeyFor(version)}.staging-999999`,
  );
  await mkdir(staging, { mode: 0o700 });
  const marker = join(staging, CLEANUP_OWNER);
  await writeFile(
    marker,
    encodeCleanupOwner({
      pid: 999999,
      path: staging,
      kind: "installer",
      host: "other-host",
    }),
    { mode: 0o600 },
  );
  const result = await start([version], { ...process.env, ...temp.env }).closed;
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe("local");
  await access(marker);
});

it("does not delete a ready prefix that only looks like staging by hostname suffix", async () => {
  // Host identities such as build.staging-123 make a ready prefix satisfy
  // isStagingDirectoryName. A retained post-publication marker must not delete
  // that warm tree when its recorded path is the pre-publish staging path.
  const version = "6.8.0-published-staging-suffix-ready";
  const temp = await createLauncherTemp();
  await seedPublishedRuntime(
    version,
    "process.stdout.write('suffix-safe');",
    temp.temporaryRoot,
  );
  const readyLooking = join(temp.cacheRoot, `ready-host.staging-123`);
  const formerStaging = join(
    temp.cacheRoot,
    `ready-host.staging-123.staging-999`,
  );
  await mkdir(readyLooking, { recursive: true, mode: 0o700 });
  await writeFile(join(readyLooking, READY_MARKER), version, { mode: 0o600 });
  await writeFile(join(readyLooking, "warm.txt"), "in-use", { mode: 0o600 });
  await writeFile(
    join(readyLooking, CLEANUP_OWNER),
    encodeCleanupOwner({ pid: 999999, path: formerStaging }),
    { mode: 0o600 },
  );
  const result = await start([version], { ...process.env, ...temp.env }).closed;
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe("suffix-safe");
  await access(join(readyLooking, READY_MARKER));
  await access(join(readyLooking, "warm.txt"));
  await access(join(readyLooking, CLEANUP_OWNER));
});

it.skipIf(process.platform === "win32")(
  "keeps newline paths exact in cleanup markers and rejects shifted line records",
  async () => {
    // A newline inside an accepted cache path shifts kind under split("\n"), so
    // an installer marker would skip its lease check. JSON keeps the path
    // atomic: matching newline paths clean up, while line-delimited records
    // that embed a newline are malformed and must not remove active staging.
    const version = "6.8.0-published-newline-marker";
    const temp = await createLauncherTemp();
    await seedPublishedRuntime(
      version,
      "process.stdout.write('newline-safe');",
      temp.temporaryRoot,
    );
    const matchingName = `cache\n${installKeyFor(version)}.staging-77`;
    const matching = join(temp.cacheRoot, matchingName);
    await mkdir(matching, { recursive: true, mode: 0o700 });
    await writeFile(join(matching, "residue.txt"), "stale", { mode: 0o600 });
    await writeFile(
      join(matching, CLEANUP_OWNER),
      encodeCleanupOwner({ pid: 999999, path: matching }),
      { mode: 0o600 },
    );
    const liveName = `${installKeyFor(version)}.staging-88`;
    const live = join(temp.cacheRoot, liveName);
    await mkdir(live, { recursive: true, mode: 0o700 });
    await writeFile(join(live, "live-work.txt"), "active", { mode: 0o600 });
    await writeFile(
      join(live, CLEANUP_OWNER),
      // Legacy line record whose embedded newline would move "installer" out of
      // the kind field and skip the live lease probe.
      `999999\n${join(temp.cacheRoot, "shifted")}\n${liveName}\ninstaller\n${hostInstallIdentityFor()}\n`,
      { mode: 0o600 },
    );
    const result = await start([version], { ...process.env, ...temp.env })
      .closed;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("newline-safe");
    await expect(access(matching)).rejects.toMatchObject({ code: "ENOENT" });
    await access(join(live, "live-work.txt"));
    await access(join(live, CLEANUP_OWNER));
  },
);

it("does not reuse another host's ready install prefix from a shared cache", async () => {
  const version = "6.8.0-published-foreign-host-prefix";
  const temp = await createLauncherTemp();
  const foreignKey = [
    version,
    process.platform,
    nativeRuntimeTargetFor(),
    process.arch,
    `abi${nodeModuleAbi}`,
    `fmt${installCacheFormat}`,
    registryCacheIdentity(defaultRegistry),
    "foreign-host",
  ].join("-");
  expect(foreignKey).not.toBe(installKeyFor(version));
  const foreignPrefix = join(temp.cacheRoot, foreignKey);
  const foreignEntry = join(
    foreignPrefix,
    "node_modules",
    "rea-agents",
    "scripts",
    "rea.mjs",
  );
  await mkdir(dirname(foreignEntry), { recursive: true, mode: 0o700 });
  await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
  if (uid !== undefined) {
    await chmod(temp.cacheRoot, 0o700).catch(() => undefined);
    await chmod(foreignPrefix, 0o700);
  }
  await writeFile(
    foreignEntry,
    `process.stdout.write("foreign-host-runtime");`,
    { mode: 0o600 },
  );
  await writeFile(join(foreignPrefix, READY_MARKER), version, { mode: 0o600 });

  const workspace = await createTestTempDirectory(
    "rea-published-foreign-host-",
  );
  const bin = join(workspace, "bin");
  await mkdir(bin);
  const npmEntry = join(bin, "npm-cli.cjs");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('local-host-runtime'); process.exit(0);", { mode: 0o600 });
`,
  );
  const { closed } = start([version], {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  });
  const result = await closed;
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("local-host-runtime");
  await access(join(installPrefix(version, temp.temporaryRoot), READY_MARKER));
  expect(await readFile(foreignEntry, "utf8")).toContain(
    "foreign-host-runtime",
  );
});

it("does not import an install prefix that lacks the ready marker", async () => {
  const version = "6.8.0-published-incomplete";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  const entry = join(
    prefix,
    "node_modules",
    "rea-agents",
    "scripts",
    "rea.mjs",
  );
  await mkdir(dirname(entry), { recursive: true, mode: 0o700 });
  await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
  if (uid !== undefined) {
    await chmod(temp.cacheRoot, 0o700).catch(() => undefined);
    await chmod(prefix, 0o700);
  }
  await writeFile(entry, `process.stdout.write("should-not-run");`, {
    mode: 0o600,
  });
  const bin = await createTestTempDirectory("rea-published-incomplete-npm-");
  const npmEntry = join(bin, "npm-cli.cjs");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
process.stderr.write("controlled npm install failure\\n");
process.exit(1);
`,
  );
  // Keep stdin open until the install failure settles so this path is not
  // confused with acquisition EOF cancellation (exit 0).
  const { closed } = start([version], {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  });
  const result = await closed;
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(
    `REA plugin failed to install rea-agents@${version}.`,
  );
  expect(result.stderr).not.toContain("should-not-run");
});

it("installs the pinned package under the private cache with an unavailable temp directory", async () => {
  const version = "6.8.0-published-install";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  await rm(prefix, { recursive: true, force: true });
  const bin = await createTestTempDirectory("rea-published-npm-");
  const npmEntry = join(bin, "npm-cli.cjs");
  const entry = join(
    prefix,
    "node_modules",
    "rea-agents",
    "scripts",
    "rea.mjs",
  );
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
process.stdout.write("added 1 package in 12ms\\n");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
require("node:assert/strict").equal(process.cwd(), prefix);
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(
  entry,
  "process.stdout.write(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), prefix: " + JSON.stringify(prefix) + " })); process.exit(0);",
  { mode: 0o600 },
);
`,
  );
  const missingTemp = join(temp.temporaryRoot, "missing-temp");
  const { child, closed } = start(
    [version],
    {
      ...process.env,
      ...temp.env,
      TMPDIR: missingTemp,
      TEMP: missingTemp,
      TMP: missingTemp,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    },
    temp.temporaryRoot,
  );
  const result = await closed;
  expect(result.code, result.stderr).toBe(0);
  const reported = JSON.parse(result.stdout) as {
    cwd: string;
    argv: string[];
    prefix: string;
  };
  expect(reported.cwd).toBe(temp.temporaryRoot);
  expect(reported.argv).toEqual(["mcp"]);
  expect(basename(reported.prefix)).toMatch(stagingNamePattern(version));
  expect(dirname(reported.prefix)).toBe(temp.cacheRoot);
  expect(result.stderr).toContain("added 1 package in 12ms");
  await access(entry);
  await access(join(prefix, READY_MARKER));
  expect(await readFile(join(prefix, READY_MARKER), "utf8")).toBe(version);
  if (uid !== undefined) {
    expect((await lstat(temp.cacheRoot)).mode & 0o777).toBe(0o700);
    expect((await lstat(prefix)).mode & 0o777).toBe(0o700);
  }
});

it("forces a local npm layout when ambient npm_config_global is true", async () => {
  const version = "6.8.0-published-global-env";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  await rm(prefix, { recursive: true, force: true });
  const bin = await createTestTempDirectory("rea-published-npm-global-");
  const npmEntry = join(bin, "npm-cli.cjs");
  const entry = join(
    prefix,
    "node_modules",
    "rea-agents",
    "scripts",
    "rea.mjs",
  );
  // Mimic POSIX npm: global mode writes {prefix}/lib/node_modules unless
  // --global=false wins over npm_config_global.
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const args = process.argv.slice(2);
process.stderr.write(JSON.stringify({ argv: args }) + "\\n");
const prefix = args[args.indexOf("--prefix") + 1];
const globalFlag = args.find((arg) => arg === "--global" || arg.startsWith("--global="));
const global =
  globalFlag === undefined
    ? process.env.npm_config_global === "true"
    : globalFlag === "--global" || globalFlag === "--global=true";
const modulesRoot = global
  ? join(prefix, "lib", "node_modules")
  : join(prefix, "node_modules");
const entry = join(modulesRoot, "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.exit(0);", { mode: 0o600 });
`,
  );
  const { child, closed } = start([version], {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
    npm_config_global: "true",
  });
  const result = await closed;
  expect(result.code, result.stderr).toBe(0);
  const reported = JSON.parse(
    result.stderr.slice(result.stderr.indexOf("{")),
  ) as { argv: string[] };
  expect(reported.argv).toContain("--global=false");
  await access(entry);
  await access(join(prefix, READY_MARKER));
  expect(await readFile(join(prefix, READY_MARKER), "utf8")).toBe(version);
});

it("pins host cpu/os/libc and optional deps on npm install over ambient overrides", async () => {
  const version = "6.8.0-published-native-target-pin";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  await rm(prefix, { recursive: true, force: true });
  const bin = await createTestTempDirectory("rea-published-npm-native-pin-");
  const npmEntry = join(bin, "npm-cli.cjs");
  const foreignArch = process.arch === "arm64" ? "x64" : "arm64";
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const args = process.argv.slice(2);
process.stderr.write(
  JSON.stringify({
    argv: args,
    runtime: process.env.npm_config_runtime,
    target: process.env.npm_config_target,
    arch: process.env.npm_config_arch,
    platform: process.env.npm_config_platform,
  }) + "\\n",
);
const prefix = args[args.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.exit(0);", { mode: 0o600 });
`,
  );
  const { closed } = start([version], {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
    npm_config_cpu: foreignArch,
    npm_config_os: "freebsd",
    npm_config_libc: "musl",
    // Legacy optional=false would otherwise omit platform natives from the
    // ready cache while npm still exits zero.
    npm_config_optional: "false",
    // ignore-scripts would skip Frida/prebuild-install while still exiting 0.
    npm_config_ignore_scripts: "true",
    // Frida/prebuild-install follows these over --cpu/--os when selecting
    // Electron or foreign bindings; pin them to this Node process.
    npm_config_runtime: "electron",
    npm_config_target: "28.0.0",
    npm_config_arch: foreignArch,
    npm_config_platform: "android",
    NPM_CONFIG_RUNTIME: "electron",
  });
  const result = await closed;
  expect(result.code, result.stderr).toBe(0);
  const reported = JSON.parse(
    result.stderr.slice(result.stderr.indexOf("{")),
  ) as {
    argv: string[];
    runtime?: string;
    target?: string;
    arch?: string;
    platform?: string;
  };
  expect(reported.argv).toContain(`--cpu=${process.arch}`);
  expect(reported.argv).toContain(`--os=${process.platform}`);
  expect(reported.argv).toContain("--include=optional");
  expect(reported.argv).toContain("--ignore-scripts=false");
  expect(reported.argv).not.toContain(`--cpu=${foreignArch}`);
  expect(reported.argv).not.toContain("--os=freebsd");
  expect(reported.runtime).toBe("node");
  expect(reported.target).toBe(process.versions.node);
  expect(reported.arch).toBe(process.arch);
  expect(reported.platform).toBe(process.platform);
  if (process.platform === "linux") {
    // Cache identity keeps "gnu"; npm's libc field uses "glibc".
    const npmLibc =
      nativeRuntimeTargetFor() === "gnu" ? "glibc" : nativeRuntimeTargetFor();
    expect(reported.argv).toContain(`--libc=${npmLibc}`);
    expect(reported.argv).not.toContain("--libc=gnu");
    expect(installKeyFor(version)).toContain(nativeRuntimeTargetFor());
  } else {
    expect(reported.argv.some((arg) => arg.startsWith("--libc="))).toBe(false);
  }
  await access(join(prefix, READY_MARKER));
});

it("does not reuse a ready cache keyed for an older install-policy format", async () => {
  const version = "6.8.0-published-policy-format";
  const temp = await createLauncherTemp();
  // Pre-format keys omit fmtN; a newer launcher must not warm-start them.
  const legacyKey = [
    version,
    process.platform,
    nativeRuntimeTargetFor(),
    process.arch,
    `abi${nodeModuleAbi}`,
    hostInstallIdentityFor(),
  ].join("-");
  expect(legacyKey).not.toBe(installKeyFor(version));
  const legacyPrefix = join(temp.cacheRoot, legacyKey);
  const legacyEntry = join(
    legacyPrefix,
    "node_modules",
    "rea-agents",
    "scripts",
    "rea.mjs",
  );
  await mkdir(dirname(legacyEntry), { recursive: true, mode: 0o700 });
  await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
  if (uid !== undefined) {
    await chmod(temp.cacheRoot, 0o700).catch(() => undefined);
    await chmod(legacyPrefix, 0o700);
  }
  await writeFile(legacyEntry, `process.stdout.write("legacy-policy");`, {
    mode: 0o600,
  });
  await writeFile(join(legacyPrefix, READY_MARKER), version, { mode: 0o600 });

  const bin = await createTestTempDirectory("rea-published-policy-npm-");
  const npmEntry = join(bin, "npm-cli.cjs");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('current-policy'); process.exit(0);", { mode: 0o600 });
`,
  );
  const { closed } = start([version], {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  });
  const result = await closed;
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("current-policy");
  const currentPrefix = installPrefix(version, temp.temporaryRoot);
  await access(join(currentPrefix, READY_MARKER));
  expect(basename(currentPrefix)).toBe(installKeyFor(version));
  expect(basename(currentPrefix)).not.toBe(legacyKey);
  await access(join(legacyPrefix, READY_MARKER));
});

it("does not reuse a ready cache keyed for a different CPU architecture", async () => {
  const version = "6.8.0-published-arch-mismatch";
  const temp = await createLauncherTemp();
  const wrongArch = process.arch === "arm64" ? "x64" : "arm64";
  // Same install-key shape as production; only the arch segment differs.
  const wrongKey = [
    version,
    process.platform,
    nativeRuntimeTargetFor(),
    wrongArch,
    `abi${nodeModuleAbi}`,
    `fmt${installCacheFormat}`,
    registryCacheIdentity(defaultRegistry),
    hostInstallIdentityFor(),
  ].join("-");
  expect(wrongKey).not.toBe(installKeyFor(version));
  const wrongPrefix = join(temp.cacheRoot, wrongKey);
  const wrongEntry = join(
    wrongPrefix,
    "node_modules",
    "rea-agents",
    "scripts",
    "rea.mjs",
  );
  await mkdir(dirname(wrongEntry), { recursive: true, mode: 0o700 });
  await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
  if (uid !== undefined) {
    await chmod(temp.cacheRoot, 0o700).catch(() => undefined);
    await chmod(wrongPrefix, 0o700);
  }
  await writeFile(wrongEntry, `process.stdout.write("wrong-arch");`, {
    mode: 0o600,
  });
  await writeFile(join(wrongPrefix, READY_MARKER), version, { mode: 0o600 });

  const bin = await createTestTempDirectory("rea-published-arch-npm-");
  const npmEntry = join(bin, "npm-cli.cjs");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('current-arch'); process.exit(0);", { mode: 0o600 });
`,
  );
  const { closed } = start([version], {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  });
  const result = await closed;
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("current-arch");
  const currentPrefix = installPrefix(version, temp.temporaryRoot);
  await access(join(currentPrefix, READY_MARKER));
  expect(basename(currentPrefix)).toBe(installKeyFor(version));
  expect(basename(currentPrefix)).not.toBe(wrongKey);
  // Other install keys stay on disk: warm clients hold no lease to prove unused.
  await access(join(wrongPrefix, READY_MARKER));
});

it("does not reuse a ready cache keyed for a different Node module ABI", async () => {
  const version = "6.8.0-published-abi-mismatch";
  const temp = await createLauncherTemp();
  const wrongAbi = nodeModuleAbi === "127" ? "115" : "127";
  // Same install-key shape as production; only the ABI segment differs.
  const wrongKey = [
    version,
    process.platform,
    nativeRuntimeTargetFor(),
    process.arch,
    `abi${wrongAbi}`,
    `fmt${installCacheFormat}`,
    registryCacheIdentity(defaultRegistry),
    hostInstallIdentityFor(),
  ].join("-");
  expect(wrongKey).not.toBe(installKeyFor(version));
  const wrongPrefix = join(temp.cacheRoot, wrongKey);
  const wrongEntry = join(
    wrongPrefix,
    "node_modules",
    "rea-agents",
    "scripts",
    "rea.mjs",
  );
  await mkdir(dirname(wrongEntry), { recursive: true, mode: 0o700 });
  await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
  if (uid !== undefined) {
    await chmod(temp.cacheRoot, 0o700).catch(() => undefined);
    await chmod(wrongPrefix, 0o700);
  }
  await writeFile(wrongEntry, `process.stdout.write("wrong-abi");`, {
    mode: 0o600,
  });
  await writeFile(join(wrongPrefix, READY_MARKER), version, { mode: 0o600 });

  const bin = await createTestTempDirectory("rea-published-abi-npm-");
  const npmEntry = join(bin, "npm-cli.cjs");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('current-abi'); process.exit(0);", { mode: 0o600 });
`,
  );
  const { closed } = start([version], {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  });
  const result = await closed;
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("current-abi");
  const currentPrefix = installPrefix(version, temp.temporaryRoot);
  await access(join(currentPrefix, READY_MARKER));
  expect(basename(currentPrefix)).toBe(installKeyFor(version));
  expect(basename(currentPrefix)).not.toBe(wrongKey);
  // Other install keys stay on disk: warm clients hold no lease to prove unused.
  await access(join(wrongPrefix, READY_MARKER));
});

it("recovers an install lock abandoned before its owner record and an abandoned recovery directory", async () => {
  const version = "6.8.0-published-abandoned-lock";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  const lockPath = lockPathFor(version, temp.temporaryRoot);
  const recoveryPath = `${lockPath}.recovery`;
  await rm(prefix, { recursive: true, force: true });
  await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
  if (uid !== undefined) await chmod(temp.cacheRoot, 0o700);
  const abandonedAt = new Date(Date.now() - 60_000);
  for (const path of [lockPath, recoveryPath]) {
    await rm(path, { recursive: true, force: true });
    await mkdir(path, { mode: 0o700 });
    await utimes(path, abandonedAt, abandonedAt);
  }
  const bin = await createTestTempDirectory("rea-published-npm-");
  const npmEntry = join(bin, "npm-cli.cjs");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('recovered'); process.exit(0);", { mode: 0o600 });
`,
  );
  const { child, closed } = start([version], {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  });
  const result = await closed;
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("recovered");
  expect(await readFile(join(prefix, READY_MARKER), "utf8")).toBe(version);
});

it.skipIf(process.platform === "win32")(
  "does not treat a lock as held when the pid file matches this process but no live lease is listening",
  async () => {
    const version = "6.8.0-published-fake-pid-lease";
    const temp = await createLauncherTemp();
    const prefix = installPrefix(version, temp.temporaryRoot);
    const lockPath = lockPathFor(version, temp.temporaryRoot);
    await rm(prefix, { recursive: true, force: true });
    await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
    if (uid !== undefined) await chmod(temp.cacheRoot, 0o700);
    await mkdir(lockPath, { mode: 0o700 });
    await writeFile(join(lockPath, "pid"), `${String(process.pid)}\n`, {
      mode: 0o600,
    });
    const bin = await createTestTempDirectory("rea-published-fake-lease-npm-");
    const npmEntry = join(bin, "npm-cli.cjs");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('lease-recovered'); process.exit(0);", { mode: 0o600 });
`,
    );
    const { child, closed } = start([version], {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    });
    const result = await closed;
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("lease-recovered");
    await access(join(prefix, READY_MARKER));
  },
);

it("coordinates concurrent cold starts through one installer publication", async () => {
  const version = "6.8.0-published-concurrent";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  const lockPath = lockPathFor(version, temp.temporaryRoot);
  await rm(prefix, { recursive: true, force: true });
  await rm(lockPath, { recursive: true, force: true });
  const workspace = await createTestTempDirectory("rea-published-concurrent-");
  const bin = join(workspace, "bin");
  await mkdir(bin);
  const npmEntry = join(bin, "npm-cli.cjs");
  const counterPath = join(workspace, "install-count");
  const releasePath = join(workspace, "release");
  const startedPath = join(workspace, "started");
  await writeFile(counterPath, "0", { mode: 0o600 });
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const counterPath = ${JSON.stringify(counterPath)};
const startedPath = ${JSON.stringify(startedPath)};
const releasePath = ${JSON.stringify(releasePath)};
const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const count = Number(readFileSync(counterPath, "utf8")) + 1;
writeFileSync(counterPath, String(count));
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('imported-too-early');", { mode: 0o600 });
writeFileSync(startedPath, prefix);
for (;;) {
  try {
    readFileSync(releasePath);
    break;
  } catch {
    sleep(20);
  }
}
writeFileSync(
  entry,
  "process.stdout.write(JSON.stringify({ installs: " + count + " })); process.exit(0);",
  { mode: 0o600 },
);
`,
  );
  const launchEnv = {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  };
  const first = start([version], launchEnv);
  const stagingPrefix = (await waitForFile(startedPath)).trim();
  expect(basename(stagingPrefix)).toMatch(stagingNamePattern(version));
  const second = start([version], launchEnv);
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(second.child.exitCode).toBeNull();
  expect(await readFile(counterPath, "utf8")).toBe("1");
  await writeFile(releasePath, "go", { mode: 0o600 });
  const [firstResult, secondResult] = await Promise.all([
    first.closed,
    second.closed,
  ]);
  expect(firstResult.code).toBe(0);
  expect(secondResult.code).toBe(0);
  expect(firstResult.stdout).toBe(JSON.stringify({ installs: 1 }));
  expect(secondResult.stdout).toBe(JSON.stringify({ installs: 1 }));
  expect(firstResult.stdout).not.toContain("imported-too-early");
  expect(secondResult.stdout).not.toContain("imported-too-early");
  expect(await readFile(counterPath, "utf8")).toBe("1");
  await access(join(prefix, READY_MARKER));
});

it("keeps a live install lease while post-bind lock verification is still running", async () => {
  // claimInstallLock binds before ACL/privacy verification so a concurrent
  // recoverer that ages the lock past grace still sees the lease and waits.
  const version = "6.8.0-published-bind-before-verify";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  const lockPath = lockPathFor(version, temp.temporaryRoot);
  await rm(prefix, { recursive: true, force: true });
  await rm(lockPath, { recursive: true, force: true });
  const workspace = await createTestTempDirectory(
    "rea-published-bind-before-verify-",
  );
  const bin = join(workspace, "bin");
  await mkdir(bin);
  const npmEntry = join(bin, "npm-cli.cjs");
  const counterPath = join(workspace, "install-count");
  const releasePath = join(workspace, "release");
  const startedPath = join(workspace, "started");
  const leaseBoundPath = join(workspace, "lease-bound");
  await writeFile(counterPath, "0", { mode: 0o600 });
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const counterPath = ${JSON.stringify(counterPath)};
const startedPath = ${JSON.stringify(startedPath)};
const releasePath = ${JSON.stringify(releasePath)};
const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const count = Number(readFileSync(counterPath, "utf8")) + 1;
writeFileSync(counterPath, String(count));
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('imported-too-early');", { mode: 0o600 });
writeFileSync(startedPath, prefix);
for (;;) {
  try {
    readFileSync(releasePath);
    break;
  } catch {
    sleep(20);
  }
}
writeFileSync(
  entry,
  "process.stdout.write(JSON.stringify({ installs: " + count + " })); process.exit(0);",
  { mode: 0o600 },
);
`,
  );

  const launcherSource = await readFile(launcher, "utf8");
  const delayedVerify = launcherSource.replace(
    "const server = await bindLockLease(lockPath);\n  try {\n    ensureVerifiedInstallLock(lockPath);",
    `const server = await bindLockLease(lockPath);\n  try {\n    writeFileSync(${JSON.stringify(leaseBoundPath)}, "bound", { mode: 0o600 });\n    await new Promise((resolve) => setTimeout(resolve, 400));\n    ensureVerifiedInstallLock(lockPath);`,
  );
  expect(delayedVerify).not.toBe(launcherSource);
  const fixtureLauncher = join(
    dirname(launcher),
    `.fixture-bind-before-verify-${String(process.pid)}.mjs`,
  );
  await writeFile(fixtureLauncher, delayedVerify, { mode: 0o600 });
  onTestFinished(async () => {
    await rm(fixtureLauncher, { force: true });
  });

  const launchEnv = {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  };
  const first = spawn(process.execPath, [fixtureLauncher, version], {
    cwd: temp.env.TMPDIR ?? tmpdir(),
    env: launchEnv,
    stdio: "pipe",
  });
  const firstClosed = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    first.stdout?.on("data", (bytes: Buffer) => {
      stdout += bytes.toString();
    });
    first.stderr?.on("data", (bytes: Buffer) => {
      stderr += bytes.toString();
    });
    first.once("error", reject);
    first.once("close", (code, signal) =>
      resolve({ code, signal, stdout, stderr }),
    );
  });
  onTestFinished(async () => {
    if (first.exitCode === null && first.signalCode === null) {
      try {
        if (first.stdin !== null && !first.stdin.destroyed) first.stdin.end();
      } catch {
        // Already closed.
      }
      if (await waitForClosed(firstClosed, LAUNCHER_TEARDOWN_GRACE_MS)) return;
      forceStopLauncherTree(first);
    }
    await firstClosed.catch(() => undefined);
  });

  await waitForFile(leaseBoundPath);
  const aged = new Date(Date.now() - 60_000);
  await utimes(lockPath, aged, aged);
  const second = start([version], launchEnv);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(second.child.exitCode).toBeNull();
  expect(await readFile(counterPath, "utf8")).toBe("0");
  await waitForFile(startedPath);
  expect(await readFile(counterPath, "utf8")).toBe("1");
  await writeFile(releasePath, "go", { mode: 0o600 });
  const [firstResult, secondResult] = await Promise.all([
    firstClosed,
    second.closed,
  ]);
  expect(firstResult.code).toBe(0);
  expect(secondResult.code).toBe(0);
  expect(firstResult.stdout).toBe(JSON.stringify({ installs: 1 }));
  expect(secondResult.stdout).toBe(JSON.stringify({ installs: 1 }));
  expect(await readFile(counterPath, "utf8")).toBe("1");
});

it.skipIf(process.platform !== "win32")(
  "reuses a verified Windows lock identity across waiter polls",
  async () => {
    const version = "6.8.0-published-windows-lock-acl-cache";
    const temp = await createLauncherTemp();
    const prefix = installPrefix(version, temp.temporaryRoot);
    const lockPath = lockPathFor(version, temp.temporaryRoot);
    await rm(prefix, { recursive: true, force: true });
    await rm(lockPath, { recursive: true, force: true });
    const workspace = await createTestTempDirectory(
      "rea-published-windows-lock-acl-cache-",
    );
    const bin = join(workspace, "bin");
    await mkdir(bin);
    const npmEntry = join(bin, "npm-cli.cjs");
    const counterPath = join(workspace, "install-count");
    const releasePath = join(workspace, "release");
    const startedPath = join(workspace, "started");
    const verifyCountPath = join(workspace, "verify-count");
    await writeFile(counterPath, "0", { mode: 0o600 });
    await writeFile(verifyCountPath, "0", { mode: 0o600 });
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const counterPath = ${JSON.stringify(counterPath)};
const startedPath = ${JSON.stringify(startedPath)};
const releasePath = ${JSON.stringify(releasePath)};
const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const count = Number(readFileSync(counterPath, "utf8")) + 1;
writeFileSync(counterPath, String(count));
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('imported-too-early');", { mode: 0o600 });
writeFileSync(startedPath, prefix);
for (;;) {
  try {
    readFileSync(releasePath);
    break;
  } catch {
    sleep(20);
  }
}
writeFileSync(
  entry,
  "process.stdout.write(JSON.stringify({ installs: " + count + " })); process.exit(0);",
  { mode: 0o600 },
);
`,
    );

    const launcherSource = await readFile(launcher, "utf8");
    // Count only post-miss permission checks, not cached-identity returns that
    // every 50 ms waiter poll still enters.
    const countedVerify = launcherSource.replace(
      'if (verifiedWindowsLockIdentity === identity) return;\n    verifyOwnedCachePath(lockPath, "lock");',
      `if (verifiedWindowsLockIdentity === identity) return;\n    writeFileSync(${JSON.stringify(verifyCountPath)}, String(Number(readFileSync(${JSON.stringify(verifyCountPath)}, "utf8")) + 1));\n    verifyOwnedCachePath(lockPath, "lock");`,
    );
    expect(countedVerify).not.toBe(launcherSource);
    const fixtureLauncher = join(
      dirname(launcher),
      `.fixture-windows-lock-acl-cache-${String(process.pid)}.mjs`,
    );
    await writeFile(fixtureLauncher, countedVerify, { mode: 0o600 });
    onTestFinished(async () => {
      await rm(fixtureLauncher, { force: true });
    });

    const launchEnv = {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    };
    const first = spawn(process.execPath, [fixtureLauncher, version], {
      cwd: temp.env.TMPDIR ?? tmpdir(),
      env: launchEnv,
      stdio: "pipe",
    });
    const firstClosed = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    }>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      first.stdout?.on("data", (bytes: Buffer) => {
        stdout += bytes.toString();
      });
      first.stderr?.on("data", (bytes: Buffer) => {
        stderr += bytes.toString();
      });
      first.once("error", reject);
      first.once("close", (code, signal) =>
        resolve({ code, signal, stdout, stderr }),
      );
    });
    onTestFinished(async () => {
      if (first.exitCode === null && first.signalCode === null) {
        try {
          if (first.stdin !== null && !first.stdin.destroyed) first.stdin.end();
        } catch {
          // Already closed.
        }
        if (await waitForClosed(firstClosed, LAUNCHER_TEARDOWN_GRACE_MS))
          return;
        forceStopLauncherTree(first);
      }
      await firstClosed.catch(() => undefined);
    });

    await waitForFile(startedPath);
    const verifyBeforeWaiter = Number.parseInt(
      await readFile(verifyCountPath, "utf8"),
      10,
    );
    const second = spawn(process.execPath, [fixtureLauncher, version], {
      cwd: temp.env.TMPDIR ?? tmpdir(),
      env: launchEnv,
      stdio: "pipe",
    });
    const secondClosed = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    }>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      second.stdout?.on("data", (bytes: Buffer) => {
        stdout += bytes.toString();
      });
      second.stderr?.on("data", (bytes: Buffer) => {
        stderr += bytes.toString();
      });
      second.once("error", reject);
      second.once("close", (code, signal) =>
        resolve({ code, signal, stdout, stderr }),
      );
    });
    onTestFinished(async () => {
      if (second.exitCode === null && second.signalCode === null) {
        try {
          if (second.stdin !== null && !second.stdin.destroyed)
            second.stdin.end();
        } catch {
          // Already closed.
        }
        if (await waitForClosed(secondClosed, LAUNCHER_TEARDOWN_GRACE_MS))
          return;
        forceStopLauncherTree(second);
      }
      await secondClosed.catch(() => undefined);
    });

    // Wait until the waiter finishes its first post-miss permission check
    // before measuring; later polls must reuse the cached identity.
    for (;;) {
      const current = Number.parseInt(
        await readFile(verifyCountPath, "utf8"),
        10,
      );
      if (current > verifyBeforeWaiter) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const verifyAfterFirstCheck = Number.parseInt(
      await readFile(verifyCountPath, "utf8"),
      10,
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(second.exitCode).toBeNull();
    const verifyDuringWait = Number.parseInt(
      await readFile(verifyCountPath, "utf8"),
      10,
    );
    expect(verifyDuringWait).toBe(verifyAfterFirstCheck);
    await writeFile(releasePath, "go", { mode: 0o600 });
    const [firstResult, secondResult] = await Promise.all([
      firstClosed,
      secondClosed,
    ]);
    expect(firstResult.code).toBe(0);
    expect(secondResult.code).toBe(0);
    expect(firstResult.stdout).toBe(JSON.stringify({ installs: 1 }));
    expect(secondResult.stdout).toBe(JSON.stringify({ installs: 1 }));
  },
);

it.skipIf(process.platform === "win32")(
  "shares one install lease across symlink-equivalent TMPDIR spellings",
  async () => {
    const version = "6.8.0-published-alias-tmpdir";
    const physicalRoot = await createTestTempDirectory(
      "rea-published-alias-physical-",
    );
    const aliasParent = await createTestTempDirectory(
      "rea-published-alias-link-",
    );
    const aliasRoot = join(aliasParent, "tmpdir-alias");
    await symlink(physicalRoot, aliasRoot);
    expect(await realpath(aliasRoot)).toBe(await realpath(physicalRoot));

    const physicalLock = lockPathFor(version, physicalRoot);
    const aliasLock = lockPathFor(version, aliasRoot);
    expect(physicalLock).not.toBe(aliasLock);
    expect(
      createHash("sha256").update(physicalLock).digest("hex").slice(0, 32),
    ).not.toBe(
      createHash("sha256").update(aliasLock).digest("hex").slice(0, 32),
    );

    const prefix = installPrefix(version, physicalRoot);
    await rm(prefix, { recursive: true, force: true });
    await rm(physicalLock, { recursive: true, force: true }).catch(
      () => undefined,
    );

    const workspace = await createTestTempDirectory(
      "rea-published-alias-tmpdir-",
    );
    const bin = join(workspace, "bin");
    await mkdir(bin);
    const npmEntry = join(bin, "npm-cli.cjs");
    const counterPath = join(workspace, "install-count");
    const releasePath = join(workspace, "release");
    const startedPath = join(workspace, "started");
    await writeFile(counterPath, "0", { mode: 0o600 });
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const counterPath = ${JSON.stringify(counterPath)};
const startedPath = ${JSON.stringify(startedPath)};
const releasePath = ${JSON.stringify(releasePath)};
const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const count = Number(readFileSync(counterPath, "utf8")) + 1;
writeFileSync(counterPath, String(count));
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('imported-too-early');", { mode: 0o600 });
writeFileSync(startedPath, prefix);
for (;;) {
  try {
    readFileSync(releasePath);
    break;
  } catch {
    sleep(20);
  }
}
writeFileSync(
  entry,
  "process.stdout.write(JSON.stringify({ installs: " + count + " })); process.exit(0);",
  { mode: 0o600 },
);
`,
    );

    const sharedPath = `${bin}${delimiter}${process.env.PATH ?? ""}`;
    const physicalEnv = {
      ...process.env,
      XDG_CACHE_HOME: physicalRoot,
      TMPDIR: physicalRoot,
      TEMP: physicalRoot,
      TMP: physicalRoot,
      PATH: sharedPath,
      npm_execpath: npmEntry,
    };
    const aliasEnv = {
      ...process.env,
      XDG_CACHE_HOME: aliasRoot,
      TMPDIR: aliasRoot,
      TEMP: aliasRoot,
      TMP: aliasRoot,
      PATH: sharedPath,
      npm_execpath: npmEntry,
    };

    const first = start([version], physicalEnv);
    const stagingPrefix = (await waitForFile(startedPath)).trim();
    expect(dirname(stagingPrefix)).toBe(cacheRootFor(physicalRoot));
    const second = start([version], aliasEnv);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(second.child.exitCode).toBeNull();
    expect(await readFile(counterPath, "utf8")).toBe("1");
    await writeFile(releasePath, "go", { mode: 0o600 });
    const [firstResult, secondResult] = await Promise.all([
      first.closed,
      second.closed,
    ]);
    expect(firstResult.code).toBe(0);
    expect(secondResult.code).toBe(0);
    expect(firstResult.stdout).toBe(JSON.stringify({ installs: 1 }));
    expect(secondResult.stdout).toBe(JSON.stringify({ installs: 1 }));
    expect(await readFile(counterPath, "utf8")).toBe("1");
    await access(join(prefix, READY_MARKER));
  },
);

it.skipIf(process.platform === "win32")(
  "prefers XDG_CACHE_HOME over TMPDIR for the native runtime cache",
  async () => {
    const version = "6.8.0-published-xdg-cache";
    const xdgRoot = await createTestTempDirectory("rea-published-xdg-cache-");
    const tmpRoot = await createTestTempDirectory("rea-published-xdg-tmpdir-");
    await seedPublishedRuntime(
      version,
      "process.stdout.write('xdg-cache'); process.exit(0);",
      xdgRoot,
    );
    const bin = await createTestTempDirectory("rea-published-xdg-npm-");
    const npmEntry = join(bin, "npm-cli.cjs");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
process.stderr.write("controlled npm install failure\\n");
process.exit(1);
`,
    );
    const { child, closed } = start([version], {
      ...process.env,
      XDG_CACHE_HOME: xdgRoot,
      TMPDIR: tmpRoot,
      TEMP: tmpRoot,
      TMP: tmpRoot,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    });
    child.stdin.end();
    const result = await closed;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("xdg-cache");
    await expect(access(cacheRootFor(tmpRoot))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await access(join(installPrefix(version, xdgRoot), READY_MARKER));
  },
);

it.skipIf(process.platform === "win32")(
  "shares one install lease across distinct TMPDIR values for one cache",
  async () => {
    // Cache identity comes from XDG_CACHE_HOME; TMPDIR must not split the live
    // lease. Past ABANDONED_LOCK_GRACE_MS a waiter that cannot see the owner's
    // socket would otherwise delete the shared lock and start a second install.
    const version = "6.8.0-published-shared-cache-distinct-tmpdir";
    const xdgRoot = await createTestTempDirectory(
      "rea-published-shared-cache-xdg-",
    );
    const tmpA = await createTestTempDirectory(
      "rea-published-shared-cache-tmp-a-",
    );
    const tmpB = await createTestTempDirectory(
      "rea-published-shared-cache-tmp-b-",
    );
    expect(tmpA).not.toBe(tmpB);

    const prefix = installPrefix(version, xdgRoot);
    const lockPath = lockPathFor(version, xdgRoot);
    await rm(prefix, { recursive: true, force: true });
    await rm(lockPath, { recursive: true, force: true }).catch(() => undefined);

    const workspace = await createTestTempDirectory(
      "rea-published-shared-cache-distinct-tmpdir-",
    );
    const bin = join(workspace, "bin");
    await mkdir(bin);
    const npmEntry = join(bin, "npm-cli.cjs");
    const counterPath = join(workspace, "install-count");
    const releasePath = join(workspace, "release");
    const startedPath = join(workspace, "started");
    await writeFile(counterPath, "0", { mode: 0o600 });
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const counterPath = ${JSON.stringify(counterPath)};
const startedPath = ${JSON.stringify(startedPath)};
const releasePath = ${JSON.stringify(releasePath)};
const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const count = Number(readFileSync(counterPath, "utf8")) + 1;
writeFileSync(counterPath, String(count));
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('imported-too-early');", { mode: 0o600 });
writeFileSync(startedPath, prefix);
for (;;) {
  try {
    readFileSync(releasePath);
    break;
  } catch {
    sleep(20);
  }
}
writeFileSync(
  entry,
  "process.stdout.write(JSON.stringify({ installs: " + count + " })); process.exit(0);",
  { mode: 0o600 },
);
`,
    );

    const sharedPath = `${bin}${delimiter}${process.env.PATH ?? ""}`;
    const firstEnv = {
      ...process.env,
      XDG_CACHE_HOME: xdgRoot,
      TMPDIR: tmpA,
      TEMP: tmpA,
      TMP: tmpA,
      PATH: sharedPath,
      npm_execpath: npmEntry,
    };
    const secondEnv = {
      ...process.env,
      XDG_CACHE_HOME: xdgRoot,
      TMPDIR: tmpB,
      TEMP: tmpB,
      TMP: tmpB,
      PATH: sharedPath,
      npm_execpath: npmEntry,
    };

    const first = start([version], firstEnv);
    const stagingPrefix = (await waitForFile(startedPath)).trim();
    expect(dirname(stagingPrefix)).toBe(cacheRootFor(xdgRoot));
    const second = start([version], secondEnv);
    // Hold past abandoned-lock grace so a split lease would reclaim the lock.
    await new Promise((resolve) => setTimeout(resolve, 5_500));
    expect(second.child.exitCode).toBeNull();
    expect(await readFile(counterPath, "utf8")).toBe("1");
    await writeFile(releasePath, "go", { mode: 0o600 });
    const [firstResult, secondResult] = await Promise.all([
      first.closed,
      second.closed,
    ]);
    expect(firstResult.code).toBe(0);
    expect(secondResult.code).toBe(0);
    expect(firstResult.stdout).toBe(JSON.stringify({ installs: 1 }));
    expect(secondResult.stdout).toBe(JSON.stringify({ installs: 1 }));
    expect(await readFile(counterPath, "utf8")).toBe("1");
    await access(join(prefix, READY_MARKER));
  },
);

it.skipIf(process.platform === "win32")(
  "falls back to TMPDIR when XDG_CACHE_HOME cannot host the cache",
  async () => {
    const version = "6.8.0-published-xdg-fallback";
    const workspace = await createTestTempDirectory(
      "rea-published-xdg-fallback-",
    );
    const unusableXdg = join(workspace, "xdg-is-a-file");
    await writeFile(unusableXdg, "not-a-directory", { mode: 0o600 });
    const home = join(workspace, "home");
    await mkdir(home, { recursive: true, mode: 0o700 });
    // Block the default ~/.cache candidate (file, not directory) so admission
    // continues to TMPDIR instead of creating a usable home cache.
    await writeFile(join(home, ".cache"), "not-a-directory", { mode: 0o600 });
    const tmpRoot = join(workspace, "tmp");
    await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
    await seedPublishedRuntime(
      version,
      "process.stdout.write('tmpdir-fallback'); process.exit(0);",
      tmpRoot,
    );
    const bin = join(workspace, "bin");
    await mkdir(bin);
    const npmEntry = join(bin, "npm-cli.cjs");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
process.stderr.write("controlled npm install failure\\n");
process.exit(1);
`,
    );
    const { child, closed } = start([version], {
      ...process.env,
      XDG_CACHE_HOME: unusableXdg,
      HOME: home,
      TMPDIR: tmpRoot,
      TEMP: tmpRoot,
      TMP: tmpRoot,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    });
    child.stdin.end();
    const result = await closed;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("tmpdir-fallback");
    await access(join(installPrefix(version, tmpRoot), READY_MARKER));
  },
);

it.skipIf(uid === undefined || process.platform === "win32")(
  "falls back when XDG_CACHE_HOME is group/other-writable without sticky protection",
  async () => {
    // A renameable parent must be refused before the shebang exec probe: another
    // local user could replace the probe directory between write and spawnSync.
    const version = "6.8.0-published-xdg-renameable";
    const workspace = await createTestTempDirectory(
      "rea-published-xdg-renameable-",
    );
    const xdgRoot = join(workspace, "xdg");
    await mkdir(xdgRoot, { recursive: true, mode: 0o700 });
    await chmod(xdgRoot, 0o777);
    const home = join(workspace, "home");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(join(home, ".cache"), "not-a-directory", { mode: 0o600 });
    const tmpRoot = join(workspace, "tmp");
    await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
    await seedPublishedRuntime(
      version,
      "process.stdout.write('renameable-fallback'); process.exit(0);",
      tmpRoot,
    );
    const bin = join(workspace, "bin");
    await mkdir(bin);
    const npmEntry = join(bin, "npm-cli.cjs");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
process.stderr.write("controlled npm install failure\\n");
process.exit(1);
`,
    );
    const { child, closed } = start([version], {
      ...process.env,
      XDG_CACHE_HOME: xdgRoot,
      HOME: home,
      TMPDIR: tmpRoot,
      TEMP: tmpRoot,
      TMP: tmpRoot,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    });
    child.stdin.end();
    const result = await closed;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("renameable-fallback");
    await access(join(installPrefix(version, tmpRoot), READY_MARKER));
    await expect(access(cacheRootFor(xdgRoot))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it.skipIf(process.platform === "win32")(
  "creates a missing XDG_CACHE_HOME before probing executable mappings",
  async () => {
    const version = "6.8.0-published-xdg-create";
    const workspace = await createTestTempDirectory(
      "rea-published-xdg-create-",
    );
    const xdgRoot = join(workspace, "missing-xdg");
    const tmpRoot = join(workspace, "tmp");
    await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
    await expect(access(xdgRoot)).rejects.toMatchObject({ code: "ENOENT" });
    const bin = join(workspace, "bin");
    await mkdir(bin);
    const npmEntry = join(bin, "npm-cli.cjs");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('created-xdg'); process.exit(0);", { mode: 0o600 });
`,
    );
    const { closed } = start([version], {
      ...process.env,
      XDG_CACHE_HOME: xdgRoot,
      // Prefer creating the caller-selected XDG over ~/.cache or TMPDIR.
      HOME: join(workspace, "no-home-cache"),
      TMPDIR: tmpRoot,
      TEMP: tmpRoot,
      TMP: tmpRoot,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    });
    const result = await closed;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("created-xdg");
    await access(xdgRoot);
    await access(join(installPrefix(version, xdgRoot), READY_MARKER));
    await expect(access(cacheRootFor(tmpRoot))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it.skipIf(process.platform === "win32")(
  "creates the default ~/.cache when XDG_CACHE_HOME is unset",
  async () => {
    const version = "6.8.0-published-home-cache-create";
    const workspace = await createTestTempDirectory(
      "rea-published-home-cache-create-",
    );
    const home = join(workspace, "home");
    await mkdir(home, { recursive: true, mode: 0o700 });
    const homeCache = join(home, ".cache");
    const tmpRoot = join(workspace, "tmp");
    await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
    await expect(access(homeCache)).rejects.toMatchObject({ code: "ENOENT" });
    const bin = join(workspace, "bin");
    await mkdir(bin);
    const npmEntry = join(bin, "npm-cli.cjs");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('created-home-cache'); process.exit(0);", { mode: 0o600 });
`,
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      TMPDIR: tmpRoot,
      TEMP: tmpRoot,
      TMP: tmpRoot,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    };
    delete env.XDG_CACHE_HOME;
    const { closed } = start([version], env);
    const result = await closed;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("created-home-cache");
    await access(homeCache);
    await access(join(installPrefix(version, homeCache), READY_MARKER));
    await expect(access(cacheRootFor(tmpRoot))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it.skipIf(process.platform === "win32")(
  "preserves trailing whitespace in a caller-selected XDG_CACHE_HOME",
  async () => {
    const version = "6.8.0-published-xdg-trailing-space";
    const workspace = await createTestTempDirectory("rea-published-xdg-space-");
    // Final path component ends with a space; trim would select a different dir.
    const xdgRoot = join(workspace, "cache-dir ");
    await mkdir(xdgRoot, { recursive: true, mode: 0o700 });
    expect(xdgRoot.endsWith(" ")).toBe(true);
    const trimmedSibling = xdgRoot.trimEnd();
    expect(trimmedSibling).not.toBe(xdgRoot);
    await mkdir(trimmedSibling, { recursive: true, mode: 0o700 });
    const tmpRoot = join(workspace, "tmp");
    await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
    const bin = join(workspace, "bin");
    await mkdir(bin);
    const npmEntry = join(bin, "npm-cli.cjs");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('spaced-xdg'); process.exit(0);", { mode: 0o600 });
`,
    );
    const { closed } = start([version], {
      ...process.env,
      XDG_CACHE_HOME: xdgRoot,
      HOME: join(workspace, "no-home-cache"),
      TMPDIR: tmpRoot,
      TEMP: tmpRoot,
      TMP: tmpRoot,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    });
    const result = await closed;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("spaced-xdg");
    await access(join(installPrefix(version, xdgRoot), READY_MARKER));
    await expect(
      access(join(installPrefix(version, trimmedSibling), READY_MARKER)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.skipIf(process.platform === "win32")(
  "admits a TMPDIR that reaches the cache parent through symlink-then-..",
  async () => {
    // path.join(parent, ".") and JS realpathSync collapse alias/../tmp to a
    // lexical sibling before the filesystem resolves the symlink; native
    // admission must keep the unnormalized spelling (PrivateRuntimeRoot).
    const version = "6.8.0-published-traversal-tmpdir";
    const root = await createTestTempDirectory(
      "rea-published-traversal-tmpdir-",
    );
    const physical = join(root, "physical");
    const temporaryRoot = join(physical, "tmp");
    await mkdir(join(physical, "child"), { recursive: true, mode: 0o700 });
    await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
    await mkdir(join(root, "outside"), { recursive: true, mode: 0o700 });
    await symlink(join(physical, "child"), join(root, "outside", "alias"));
    const selectedRoot = `${root}/outside/alias/../tmp`;
    expect(await realpath(selectedRoot)).toBe(await realpath(temporaryRoot));

    await seedPublishedRuntime(
      version,
      `
      process.stderr.write(JSON.stringify({
        cwd: process.cwd(),
        entry: process.argv[1],
      }));
      process.exit(0);
    `,
      temporaryRoot,
    );

    const bin = join(root, "bin");
    await mkdir(bin);
    const npmEntry = join(bin, "npm-cli.cjs");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
process.stderr.write("controlled npm install failure\\n");
process.exit(1);
`,
    );

    const { child, closed } = start(
      [version],
      {
        ...process.env,
        XDG_CACHE_HOME: selectedRoot,
        TMPDIR: selectedRoot,
        TEMP: selectedRoot,
        TMP: selectedRoot,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        npm_execpath: npmEntry,
      },
      temporaryRoot,
    );
    child.stdin.end();
    const result = await closed;
    expect(result).toMatchObject({ code: 0, signal: null, stdout: "" });
    const reported = JSON.parse(result.stderr) as {
      cwd: string;
      entry: string;
    };
    expect(reported.cwd).toBe(temporaryRoot);
    expect(reported.entry).toBe(
      join(
        installPrefix(version, temporaryRoot),
        "node_modules",
        "rea-agents",
        "scripts",
        "rea.mjs",
      ),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "selects one lease socket root for short and long TMPDIR aliases",
  async () => {
    const version = "6.8.0-published-alias-socket-root";
    const leaseDirectoryName =
      uid === undefined ? "rea-mcp-l" : `rea-mcp-l-${uid}`;
    const sampleSocketName = `${"0".repeat(32)}.sock`;
    const leaseSocketFits = (cacheParent: string) =>
      Buffer.byteLength(
        join(cacheRootFor(cacheParent), leaseDirectoryName, sampleSocketName),
        "utf8",
      ) <= posixLeaseSocketPathLimit;

    // Short physical cache parent under /tmp so the preferred lease socket
    // under the admitted cache root fits; a long symlink spelling of the same
    // parent sits past the sun_path budget and would fall back to /tmp if
    // length were checked before realpath. Size the mkdtemp stem from the
    // complete socket path so macOS /private/tmp and five-digit UIDs stay
    // within Darwin's 103-byte limit.
    const { physicalRoot } = await createSunPathSafeCacheParent(
      leaseDirectoryName,
      sampleSocketName,
      posixLeaseSocketPathLimit,
    );
    onTestFinished(async () => {
      await removeTestWorkspace(physicalRoot);
    });
    expect(leaseSocketFits(physicalRoot)).toBe(true);

    let longParent = await createTestTempDirectory(
      "rea-published-alias-socket-long-",
    );
    while (leaseSocketFits(join(longParent, "tmpdir-alias"))) {
      longParent = join(longParent, "n".repeat(24));
      await mkdir(longParent, { recursive: true, mode: 0o700 });
    }
    const aliasRoot = join(longParent, "tmpdir-alias");
    await symlink(physicalRoot, aliasRoot);
    expect(await realpath(aliasRoot)).toBe(physicalRoot);
    expect(leaseSocketFits(aliasRoot)).toBe(false);

    const expectedSocketRoot = join(
      cacheRootFor(physicalRoot),
      leaseDirectoryName,
    );
    const rawAliasSocketRoot = join("/tmp", leaseDirectoryName);
    expect(expectedSocketRoot).not.toBe(rawAliasSocketRoot);

    const physicalLock = lockPathFor(version, physicalRoot);
    const lockKey = createHash("sha256")
      .update(physicalLock)
      .digest("hex")
      .slice(0, 32);
    const expectedLeaseSocket = join(expectedSocketRoot, `${lockKey}.sock`);
    const rawAliasLeaseSocket = join(rawAliasSocketRoot, `${lockKey}.sock`);

    const prefix = installPrefix(version, physicalRoot);
    await rm(prefix, { recursive: true, force: true });
    await rm(physicalLock, { recursive: true, force: true }).catch(
      () => undefined,
    );
    await rm(expectedLeaseSocket, { force: true }).catch(() => undefined);
    await rm(rawAliasLeaseSocket, { force: true }).catch(() => undefined);

    const workspace = await createTestTempDirectory(
      "rea-published-alias-socket-",
    );
    const bin = join(workspace, "bin");
    await mkdir(bin);
    const npmEntry = join(bin, "npm-cli.cjs");
    const counterPath = join(workspace, "install-count");
    const releasePath = join(workspace, "release");
    const startedPath = join(workspace, "started");
    await writeFile(counterPath, "0", { mode: 0o600 });
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const counterPath = ${JSON.stringify(counterPath)};
const startedPath = ${JSON.stringify(startedPath)};
const releasePath = ${JSON.stringify(releasePath)};
const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const count = Number(readFileSync(counterPath, "utf8")) + 1;
writeFileSync(counterPath, String(count));
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('imported-too-early');", { mode: 0o600 });
writeFileSync(startedPath, prefix);
for (;;) {
  try {
    readFileSync(releasePath);
    break;
  } catch {
    sleep(20);
  }
}
writeFileSync(
  entry,
  "process.stdout.write(JSON.stringify({ installs: " + count + " })); process.exit(0);",
  { mode: 0o600 },
);
`,
    );

    const sharedPath = `${bin}${delimiter}${process.env.PATH ?? ""}`;
    const physicalEnv = {
      ...process.env,
      XDG_CACHE_HOME: physicalRoot,
      TMPDIR: physicalRoot,
      TEMP: physicalRoot,
      TMP: physicalRoot,
      PATH: sharedPath,
      npm_execpath: npmEntry,
    };
    const aliasEnv = {
      ...process.env,
      XDG_CACHE_HOME: aliasRoot,
      TMPDIR: aliasRoot,
      TEMP: aliasRoot,
      TMP: aliasRoot,
      PATH: sharedPath,
      npm_execpath: npmEntry,
    };

    const first = start([version], physicalEnv);
    await waitForFile(startedPath);
    await access(expectedLeaseSocket);
    await expect(access(rawAliasLeaseSocket)).rejects.toMatchObject({
      code: "ENOENT",
    });

    const second = start([version], aliasEnv);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(second.child.exitCode).toBeNull();
    expect(await readFile(counterPath, "utf8")).toBe("1");
    await access(expectedLeaseSocket);
    await expect(access(rawAliasLeaseSocket)).rejects.toMatchObject({
      code: "ENOENT",
    });

    await writeFile(releasePath, "go", { mode: 0o600 });
    const [firstResult, secondResult] = await Promise.all([
      first.closed,
      second.closed,
    ]);
    expect(firstResult.code).toBe(0);
    expect(secondResult.code).toBe(0);
    expect(firstResult.stdout).toBe(JSON.stringify({ installs: 1 }));
    expect(secondResult.stdout).toBe(JSON.stringify({ installs: 1 }));
    expect(await readFile(counterPath, "utf8")).toBe("1");
  },
);

it.skipIf(process.platform === "win32")(
  "falls back to /tmp when the preferred cache root rejects AF_UNIX sockets",
  async () => {
    const version = "6.8.0-published-socket-fallback";
    const leaseDirectoryName =
      uid === undefined ? "rea-mcp-l" : `rea-mcp-l-${uid}`;
    const sampleSocketName = `${"0".repeat(32)}.sock`;
    // Prefer a sun_path-safe cache parent so the preferred lease socket is a
    // bind candidate; otherwise macOS excludes a long createLauncherTemp path
    // before listen and the blocking directory never exercises fallback.
    const { physicalRoot, socketBytesFor } = await createSunPathSafeCacheParent(
      leaseDirectoryName,
      sampleSocketName,
      posixLeaseSocketPathLimit,
    );
    onTestFinished(async () => {
      await removeTestWorkspace(physicalRoot);
    });
    const preferredLeaseSocketSample = join(
      cacheRootFor(physicalRoot),
      leaseDirectoryName,
      sampleSocketName,
    );
    expect(socketBytesFor(physicalRoot)).toBeLessThanOrEqual(
      posixLeaseSocketPathLimit,
    );
    expect(
      Buffer.byteLength(preferredLeaseSocketSample, "utf8"),
    ).toBeLessThanOrEqual(posixLeaseSocketPathLimit);

    const lockPath = lockPathFor(version, physicalRoot);
    const lockKey = createHash("sha256")
      .update(lockPath)
      .digest("hex")
      .slice(0, 32);
    const cacheRoot = cacheRootFor(physicalRoot);
    const preferredLeaseRoot = join(cacheRoot, leaseDirectoryName);
    const preferredLeaseSocket = join(preferredLeaseRoot, `${lockKey}.sock`);
    const fallbackLeaseSocket = join(
      "/tmp",
      leaseDirectoryName,
      `${lockKey}.sock`,
    );
    expect(preferredLeaseSocket).not.toBe(fallbackLeaseSocket);
    expect(Buffer.byteLength(preferredLeaseSocket, "utf8")).toBeLessThanOrEqual(
      posixLeaseSocketPathLimit,
    );

    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    if (uid !== undefined) await chmod(cacheRoot, 0o700);
    await mkdir(preferredLeaseRoot, { recursive: true, mode: 0o700 });
    if (uid !== undefined) await chmod(preferredLeaseRoot, 0o700);
    // A directory at the preferred socket path makes listen() fail after the
    // non-recursive rmSync no-op, simulating a cache FS that rejects AF_UNIX.
    await mkdir(preferredLeaseSocket, { recursive: true, mode: 0o700 });
    await rm(fallbackLeaseSocket, { force: true }).catch(() => undefined);

    const bin = await createTestTempDirectory(
      "rea-published-socket-fallback-npm-",
    );
    const npmEntry = join(bin, "npm-cli.cjs");
    const startedPath = join(bin, "started");
    const releasePath = join(bin, "release");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const startedPath = ${JSON.stringify(startedPath)};
const releasePath = ${JSON.stringify(releasePath)};
const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('imported-too-early');", { mode: 0o600 });
writeFileSync(startedPath, prefix);
for (;;) {
  try {
    readFileSync(releasePath);
    break;
  } catch {
    sleep(20);
  }
}
writeFileSync(
  entry,
  "process.stdout.write('socket-fallback'); process.exit(0);",
  { mode: 0o600 },
);
`,
    );

    const env = {
      ...process.env,
      XDG_CACHE_HOME: physicalRoot,
      TMPDIR: physicalRoot,
      TEMP: physicalRoot,
      TMP: physicalRoot,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    };
    const { closed } = start([version], env);
    await waitForFile(startedPath);
    await access(fallbackLeaseSocket);
    // Preferred path remains a blocking directory, not a listening socket.
    expect((await lstat(preferredLeaseSocket)).isDirectory()).toBe(true);

    const waiter = start([version], env);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(waiter.child.exitCode).toBeNull();

    await writeFile(releasePath, "go", { mode: 0o600 });
    const [firstResult, secondResult] = await Promise.all([
      closed,
      waiter.closed,
    ]);
    expect(firstResult.code, firstResult.stderr).toBe(0);
    expect(secondResult.code, secondResult.stderr).toBe(0);
    expect(firstResult.stdout).toBe("socket-fallback");
    expect(secondResult.stdout).toBe("socket-fallback");
    await access(join(installPrefix(version, physicalRoot), READY_MARKER));
  },
);

it.skipIf(process.platform === "win32")(
  "applies the host sun_path budget when selecting a preferred lease socket root",
  async () => {
    const version = "6.8.0-published-sun-path-budget";
    const leaseDirectoryName =
      uid === undefined ? "rea-mcp-l" : `rea-mcp-l-${uid}`;
    const sampleSocketName = `${"0".repeat(32)}.sock`;

    // A 105-byte preferred socket fits Linux's 107-byte budget but exceeds
    // Darwin's 103-byte sun_path; the launcher must choose accordingly.
    // Size the mkdtemp stem from the complete socket path so the base stays
    // short enough to pad up to targetBytes even on macOS with multi-digit UIDs.
    const targetBytes = 105;
    expect(targetBytes).toBeGreaterThan(103);
    expect(targetBytes).toBeLessThanOrEqual(107);

    const { physicalRoot: baseRoot, socketBytesFor: socketBytes } =
      await createSunPathSafeCacheParent(
        leaseDirectoryName,
        sampleSocketName,
        // Leave at least one byte of pad headroom below targetBytes.
        targetBytes - 2,
      );
    onTestFinished(async () => {
      await removeTestWorkspace(baseRoot);
    });
    const pad = targetBytes - socketBytes(baseRoot) - 1; // -1 for path separator
    expect(pad).toBeGreaterThan(0);
    const physicalRoot = join(baseRoot, "p".repeat(pad));
    await mkdir(physicalRoot, { recursive: true, mode: 0o700 });
    expect(socketBytes(physicalRoot)).toBe(targetBytes);

    const preferredSocketRoot = join(
      cacheRootFor(physicalRoot),
      leaseDirectoryName,
    );
    const fallbackSocketRoot = join("/tmp", leaseDirectoryName);
    const expectsPreferred = targetBytes <= posixLeaseSocketPathLimit;
    expect(expectsPreferred).toBe(process.platform !== "darwin");

    const physicalLock = lockPathFor(version, physicalRoot);
    const lockKey = createHash("sha256")
      .update(physicalLock)
      .digest("hex")
      .slice(0, 32);
    const preferredLeaseSocket = join(preferredSocketRoot, `${lockKey}.sock`);
    const fallbackLeaseSocket = join(fallbackSocketRoot, `${lockKey}.sock`);

    const prefix = installPrefix(version, physicalRoot);
    await rm(prefix, { recursive: true, force: true });
    await rm(physicalLock, { recursive: true, force: true }).catch(
      () => undefined,
    );
    await rm(preferredLeaseSocket, { force: true }).catch(() => undefined);
    await rm(fallbackLeaseSocket, { force: true }).catch(() => undefined);

    const workspace = await createTestTempDirectory("rea-published-sun-path-");
    const bin = join(workspace, "bin");
    await mkdir(bin);
    const npmEntry = join(bin, "npm-cli.cjs");
    const startedPath = join(workspace, "started");
    const releasePath = join(workspace, "release");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const startedPath = ${JSON.stringify(startedPath)};
const releasePath = ${JSON.stringify(releasePath)};
const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('imported-too-early');", { mode: 0o600 });
writeFileSync(startedPath, prefix);
for (;;) {
  try {
    readFileSync(releasePath);
    break;
  } catch {
    sleep(20);
  }
}
writeFileSync(
  entry,
  "process.stdout.write('ok'); process.exit(0);",
  { mode: 0o600 },
);
`,
    );

    const { child, closed } = start([version], {
      ...process.env,
      XDG_CACHE_HOME: physicalRoot,
      TMPDIR: physicalRoot,
      TEMP: physicalRoot,
      TMP: physicalRoot,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    });
    await waitForFile(startedPath);
    if (expectsPreferred) {
      await access(preferredLeaseSocket);
      await expect(access(fallbackLeaseSocket)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } else {
      await access(fallbackLeaseSocket);
      await expect(access(preferredLeaseSocket)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    await writeFile(releasePath, "go", { mode: 0o600 });
    const result = await closed;
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("ok");
  },
);

it("leaves a stale install lock unchanged while another process reserves recovery", async () => {
  const version = "6.8.0-published-recovery-busy";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  const lockPath = lockPathFor(version, temp.temporaryRoot);
  const recoveryPath = `${lockPath}.recovery`;
  await rm(prefix, { recursive: true, force: true });
  await rm(lockPath, { recursive: true, force: true });
  await rm(recoveryPath, { recursive: true, force: true });
  await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
  if (uid !== undefined)
    await chmod(temp.cacheRoot, 0o700).catch(() => undefined);
  await mkdir(lockPath, { mode: 0o700 });
  if (uid !== undefined) await chmod(lockPath, 0o700);
  await writeFile(join(lockPath, "pid"), "2147483647\n", { mode: 0o600 });
  await mkdir(recoveryPath, { mode: 0o700 });
  const workspace = await createTestTempDirectory(
    "rea-published-recovery-busy-",
  );
  const bin = join(workspace, "bin");
  await mkdir(bin);
  const npmEntry = join(bin, "npm-cli.cjs");
  const counterPath = join(workspace, "install-count");
  await writeFile(counterPath, "0", { mode: 0o600 });
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const counterPath = ${JSON.stringify(counterPath)};
writeFileSync(counterPath, String(Number(readFileSync(counterPath, "utf8")) + 1));
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.exit(0);", { mode: 0o600 });
`,
  );
  const stale = await lstat(lockPath);
  const { child, closed } = start([version], {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(child.exitCode).toBeNull();
  expect(await readFile(counterPath, "utf8")).toBe("0");
  expect((await lstat(lockPath)).ino).toBe(stale.ino);
  expect(await readFile(join(lockPath, "pid"), "utf8")).toBe("2147483647\n");
  await rm(recoveryPath, { recursive: true, force: true });
  const result = await closed;
  expect(result.code).toBe(0);
  expect(await readFile(counterPath, "utf8")).toBe("1");
  await access(join(prefix, READY_MARKER));
});

it("preserves a freshly claimed install lock during recovery recheck", async () => {
  // Outer age check can pass on an abandoned lock; a third client may then
  // claim the pathname before the recoverer's inner recheck. Without a grace
  // check under the recovery barrier, that unbound fresh lock is deleted.
  const version = "6.8.0-published-recovery-fresh-claim";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  const lockPath = lockPathFor(version, temp.temporaryRoot);
  const recoveryPath = `${lockPath}.recovery`;
  await rm(prefix, { recursive: true, force: true });
  await rm(lockPath, { recursive: true, force: true });
  await rm(recoveryPath, { recursive: true, force: true });
  await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
  if (uid !== undefined)
    await chmod(temp.cacheRoot, 0o700).catch(() => undefined);
  await mkdir(lockPath, { mode: 0o700 });
  if (uid !== undefined) await chmod(lockPath, 0o700);
  await writeFile(join(lockPath, "pid"), "2147483647\n", { mode: 0o600 });
  const abandonedAt = new Date(Date.now() - 60_000);
  await utimes(lockPath, abandonedAt, abandonedAt);

  const workspace = await createTestTempDirectory(
    "rea-published-recovery-fresh-claim-",
  );
  const bin = join(workspace, "bin");
  await mkdir(bin);
  const npmEntry = join(bin, "npm-cli.cjs");
  const counterPath = join(workspace, "install-count");
  const plantedPid = "123456789\n";
  await writeFile(counterPath, "0", { mode: 0o600 });
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const counterPath = ${JSON.stringify(counterPath)};
writeFileSync(counterPath, String(Number(readFileSync(counterPath, "utf8")) + 1));
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('after-fresh-claim'); process.exit(0);", { mode: 0o600 });
`,
  );

  // Widen only the inner recovery recheck window so the plant can land after
  // claimInstallLock fails and before the grace/delete decision. Production
  // probeLockOwner is unchanged; this copy still runs the real grace check.
  // Keep the fixture beside the real launcher so ./lib/npm-invocation.mjs resolves.
  const fixtureLauncher = join(
    dirname(launcher),
    `.fixture-recovery-fresh-claim-${String(process.pid)}.mjs`,
  );
  const launcherSource = await readFile(launcher, "utf8");
  const delayedAlive = launcherSource.replace(
    "const probeLockOwner = async (lockPath) => {",
    "const probeLockOwner = async (lockPath) => {\n  await new Promise((r) => setTimeout(r, 200));",
  );
  expect(delayedAlive).not.toBe(launcherSource);
  await writeFile(fixtureLauncher, delayedAlive, { mode: 0o600 });
  onTestFinished(async () => {
    await rm(fixtureLauncher, { force: true });
  });

  const plantFreshClaim = (async () => {
    for (;;) {
      try {
        await access(recoveryPath);
        break;
      } catch (cause) {
        if (
          cause === null ||
          typeof cause !== "object" ||
          !("code" in cause) ||
          cause.code !== "ENOENT"
        )
          throw cause;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    // Simulate a failed install releasing the abandoned lock and a third
    // client claiming the pathname before the recoverer's lease recheck.
    rmSync(lockPath, { recursive: true, force: true });
    mkdirSync(lockPath, { mode: 0o700 });
    if (uid !== undefined) chmodSync(lockPath, 0o700);
    writeFileSync(join(lockPath, "pid"), plantedPid, { mode: 0o600 });
  })();

  const child = spawn(process.execPath, [fixtureLauncher, version], {
    cwd: temp.env.TMPDIR ?? tmpdir(),
    env: {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    },
    stdio: "pipe",
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (bytes: Buffer) => {
    stdout += bytes.toString();
  });
  child.stderr?.on("data", (bytes: Buffer) => {
    stderr += bytes.toString();
  });
  const closed = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) =>
      resolve({ code, signal, stdout, stderr }),
    );
  });
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (child.stdin !== null && !child.stdin.destroyed) child.stdin.end();
      } catch {
        // Already closed.
      }
      if (await waitForClosed(closed, LAUNCHER_TEARDOWN_GRACE_MS)) return;
      forceStopLauncherTree(child);
    }
    await closed.catch(() => undefined);
  });

  await plantFreshClaim;
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(child.exitCode).toBeNull();
  expect(await readFile(counterPath, "utf8")).toBe("0");
  expect(await readFile(join(lockPath, "pid"), "utf8")).toBe(plantedPid);

  const aged = new Date(Date.now() - 60_000);
  await utimes(lockPath, aged, aged);
  const result = await closed;
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("after-fresh-claim");
  expect(await readFile(counterPath, "utf8")).toBe("1");
  await access(join(prefix, READY_MARKER));
});

it("leaves a past-grace install lock untouched when the lease probe is unresolved", async () => {
  // Timeouts and non-absent errors must not count as a stopped owner. A fixture
  // probe that stays unknown past grace must leave the lock and skip install.
  const version = "6.8.0-published-probe-unknown-lock";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  const lockPath = lockPathFor(version, temp.temporaryRoot);
  await rm(prefix, { recursive: true, force: true });
  await rm(lockPath, { recursive: true, force: true });
  await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
  if (uid !== undefined)
    await chmod(temp.cacheRoot, 0o700).catch(() => undefined);
  await mkdir(lockPath, { mode: 0o700 });
  if (uid !== undefined) await chmod(lockPath, 0o700);
  await writeFile(join(lockPath, "pid"), "2147483647\n", { mode: 0o600 });
  const abandonedAt = new Date(Date.now() - 60_000);
  await utimes(lockPath, abandonedAt, abandonedAt);

  const workspace = await createTestTempDirectory(
    "rea-published-probe-unknown-lock-",
  );
  const bin = join(workspace, "bin");
  await mkdir(bin);
  const npmEntry = join(bin, "npm-cli.cjs");
  const counterPath = join(workspace, "install-count");
  await writeFile(counterPath, "0", { mode: 0o600 });
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const counterPath = ${JSON.stringify(counterPath)};
writeFileSync(counterPath, String(Number(readFileSync(counterPath, "utf8")) + 1));
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.exit(0);", { mode: 0o600 });
`,
  );

  const fixtureLauncher = join(
    dirname(launcher),
    `.fixture-probe-unknown-lock-${String(process.pid)}.mjs`,
  );
  const launcherSource = await readFile(launcher, "utf8");
  const unknownProbe = launcherSource.replace(
    "const probeLockOwner = async (lockPath) => {",
    'const probeLockOwner = async (lockPath) => {\n  return "unknown";',
  );
  expect(unknownProbe).not.toBe(launcherSource);
  await writeFile(fixtureLauncher, unknownProbe, { mode: 0o600 });
  onTestFinished(async () => {
    await rm(fixtureLauncher, { force: true });
  });

  const stale = await lstat(lockPath);
  const child = spawn(process.execPath, [fixtureLauncher, version], {
    cwd: temp.env.TMPDIR ?? tmpdir(),
    env: {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
      npm_config_registry: defaultRegistry,
    },
    stdio: "pipe",
  });
  const closed = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (child.stdin !== null && !child.stdin.destroyed) child.stdin.end();
      } catch {
        // Already closed.
      }
      if (await waitForClosed(closed, LAUNCHER_TEARDOWN_GRACE_MS)) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      if (await waitForClosed(closed, LAUNCHER_TEARDOWN_GRACE_MS)) return;
      forceStopLauncherTree(child);
    }
    await closed.catch(() => undefined);
  });

  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(child.exitCode).toBeNull();
  expect(await readFile(counterPath, "utf8")).toBe("0");
  expect((await lstat(lockPath)).ino).toBe(stale.ino);
  expect(await readFile(join(lockPath, "pid"), "utf8")).toBe("2147483647\n");
  child.kill("SIGTERM");
  await closed;
});

it("leaves installer-retained staging untouched when the lease probe is unresolved", async () => {
  // Retained staging with an installer marker must survive unknown probes so a
  // transient EMFILE/timeout cannot delete a live installer's working tree.
  // Ready cache lets the launcher finish without lock recovery after cleanup.
  const version = "6.8.0-published-probe-unknown-staging";
  const temp = await createLauncherTemp();
  await seedPublishedRuntime(
    version,
    "process.stdout.write('kept-staging'); process.exit(0);",
    temp.temporaryRoot,
  );
  const staging = join(temp.cacheRoot, `${installKeyFor(version)}.staging-77`);
  const lockPath = lockPathFor(version, temp.temporaryRoot);
  await mkdir(staging, { recursive: true, mode: 0o700 });
  await writeFile(join(staging, "leftover.txt"), "live-work", { mode: 0o600 });
  await writeFile(
    join(staging, CLEANUP_OWNER),
    encodeCleanupOwner({
      pid: 999999,
      path: staging,
      kind: "installer",
      host: hostInstallIdentityFor(),
    }),
    { mode: 0o600 },
  );
  await mkdir(lockPath, { mode: 0o700 });
  if (uid !== undefined) await chmod(lockPath, 0o700);
  await writeFile(join(lockPath, "pid"), "2147483647\n", { mode: 0o600 });

  const fixtureLauncher = join(
    dirname(launcher),
    `.fixture-probe-unknown-staging-${String(process.pid)}.mjs`,
  );
  const launcherSource = await readFile(launcher, "utf8");
  const unknownProbe = launcherSource.replace(
    "const probeLockOwner = async (lockPath) => {",
    'const probeLockOwner = async (lockPath) => {\n  return "unknown";',
  );
  expect(unknownProbe).not.toBe(launcherSource);
  await writeFile(fixtureLauncher, unknownProbe, { mode: 0o600 });
  onTestFinished(async () => {
    await rm(fixtureLauncher, { force: true });
  });

  const child = spawn(process.execPath, [fixtureLauncher, version], {
    cwd: temp.env.TMPDIR ?? tmpdir(),
    env: {
      ...process.env,
      ...temp.env,
      npm_config_registry: defaultRegistry,
    },
    stdio: "pipe",
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (bytes: Buffer) => {
    stdout += bytes.toString();
  });
  child.stderr?.on("data", (bytes: Buffer) => {
    stderr += bytes.toString();
  });
  const closed = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) =>
      resolve({ code, signal, stdout, stderr }),
    );
  });
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (child.stdin !== null && !child.stdin.destroyed) child.stdin.end();
      } catch {
        // Already closed.
      }
      if (await waitForClosed(closed, LAUNCHER_TEARDOWN_GRACE_MS)) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      if (await waitForClosed(closed, LAUNCHER_TEARDOWN_GRACE_MS)) return;
      forceStopLauncherTree(child);
    }
    await closed.catch(() => undefined);
  });

  const result = await closed;
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe("kept-staging");
  await access(join(staging, "leftover.txt"));
  await access(join(staging, CLEANUP_OWNER));
});

it.skipIf(process.platform === "win32")(
  "recovers a past-grace lock whose lease socket refuses connections",
  async () => {
    // A leftover socket file with no listener is confirmed absent (ECONNREFUSED)
    // and must still recover after grace, unlike unresolved probe failures.
    const version = "6.8.0-published-probe-refused-lock";
    const temp = await createLauncherTemp();
    const prefix = installPrefix(version, temp.temporaryRoot);
    const lockPath = lockPathFor(version, temp.temporaryRoot);
    await rm(prefix, { recursive: true, force: true });
    await rm(lockPath, { recursive: true, force: true });
    await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
    if (uid !== undefined)
      await chmod(temp.cacheRoot, 0o700).catch(() => undefined);
    await mkdir(lockPath, { mode: 0o700 });
    if (uid !== undefined) await chmod(lockPath, 0o700);
    await writeFile(join(lockPath, "pid"), "2147483647\n", { mode: 0o600 });
    const abandonedAt = new Date(Date.now() - 60_000);
    await utimes(lockPath, abandonedAt, abandonedAt);

    const lockKey = createHash("sha256")
      .update(lockPath)
      .digest("hex")
      .slice(0, 32);
    const leaseDirName = uid === undefined ? "rea-mcp-l" : `rea-mcp-l-${uid}`;
    for (const root of [
      join(temp.cacheRoot, leaseDirName),
      join("/tmp", leaseDirName),
    ]) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      if (uid !== undefined) await chmod(root, 0o700).catch(() => undefined);
      await writeFile(join(root, `${lockKey}.sock`), "", { mode: 0o600 });
    }

    const bin = await createTestTempDirectory(
      "rea-published-probe-refused-npm-",
    );
    const npmEntry = join(bin, "npm-cli.cjs");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('refused-recovered'); process.exit(0);", { mode: 0o600 });
`,
    );
    const { closed } = start([version], {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    });
    const result = await closed;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("refused-recovered");
    await access(join(prefix, READY_MARKER));
  },
);

it("serializes stale install-lock recovery so concurrent recoverers share one publication", async () => {
  const version = "6.8.0-published-stale-recovery";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  const lockPath = lockPathFor(version, temp.temporaryRoot);
  const recoveryPath = `${lockPath}.recovery`;
  await rm(prefix, { recursive: true, force: true });
  await rm(lockPath, { recursive: true, force: true });
  await rm(recoveryPath, { recursive: true, force: true });
  await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
  if (uid !== undefined)
    await chmod(temp.cacheRoot, 0o700).catch(() => undefined);
  await mkdir(lockPath, { mode: 0o700 });
  if (uid !== undefined) await chmod(lockPath, 0o700);
  await writeFile(join(lockPath, "pid"), "2147483647\n", { mode: 0o600 });
  const workspace = await createTestTempDirectory(
    "rea-published-stale-recovery-",
  );
  const bin = join(workspace, "bin");
  await mkdir(bin);
  const npmEntry = join(bin, "npm-cli.cjs");
  const counterPath = join(workspace, "install-count");
  const releasePath = join(workspace, "release");
  const startedPath = join(workspace, "started");
  const runtimeHoldPath = join(workspace, "runtime-hold");
  await writeFile(counterPath, "0", { mode: 0o600 });
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const counterPath = ${JSON.stringify(counterPath)};
const startedPath = ${JSON.stringify(startedPath)};
const releasePath = ${JSON.stringify(releasePath)};
const runtimeHoldPath = ${JSON.stringify(runtimeHoldPath)};
const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const count = Number(readFileSync(counterPath, "utf8")) + 1;
writeFileSync(counterPath, String(count));
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('imported-too-early');", { mode: 0o600 });
writeFileSync(startedPath, prefix);
for (;;) {
  try {
    readFileSync(releasePath);
    break;
  } catch {
    sleep(20);
  }
}
writeFileSync(
  entry,
  [
    'import { readFileSync } from "node:fs";',
    "const hold = " + JSON.stringify(runtimeHoldPath) + ";",
    "const sleep = (ms) =>",
    "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);",
    "process.stdout.write(JSON.stringify({ installs: " + count + " }));",
    "for (;;) {",
    "  try {",
    "    readFileSync(hold);",
    "    break;",
    "  } catch {",
    "    sleep(20);",
    "  }",
    "}",
    "process.exit(0);",
  ].join("\\n"),
  { mode: 0o600 },
);
`,
  );
  const launchEnv = {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  };
  const first = start([version], launchEnv);
  const second = start([version], launchEnv);
  const sawImport = Promise.all([
    awaitStdoutChunk(first.child, "first"),
    awaitStdoutChunk(second.child, "second"),
  ]);
  const stagingPrefix = (await waitForFile(startedPath)).trim();
  expect(basename(stagingPrefix)).toMatch(stagingNamePattern(version));
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(first.child.exitCode).toBeNull();
  expect(second.child.exitCode).toBeNull();
  expect(await readFile(counterPath, "utf8")).toBe("1");
  await writeFile(releasePath, "go", { mode: 0o600 });
  await sawImport;
  expect(await readFile(counterPath, "utf8")).toBe("1");
  await access(join(prefix, READY_MARKER));
  await writeFile(runtimeHoldPath, "done", { mode: 0o600 });
  const [firstResult, secondResult] = await Promise.all([
    first.closed,
    second.closed,
  ]);
  expect(firstResult.code).toBe(0);
  expect(secondResult.code).toBe(0);
  expect(firstResult.stdout).toBe(JSON.stringify({ installs: 1 }));
  expect(secondResult.stdout).toBe(JSON.stringify({ installs: 1 }));
  expect(firstResult.stdout).not.toContain("imported-too-early");
  expect(secondResult.stdout).not.toContain("imported-too-early");
  expect(await readFile(counterPath, "utf8")).toBe("1");
});

it("retries retained staging cleanup on a later successful launch", async () => {
  const version = "6.8.0-published-staging-retry";
  const temp = await createLauncherTemp();
  const staging = join(temp.cacheRoot, `${installKeyFor(version)}.staging-123`);
  await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
  if (uid !== undefined) await chmod(temp.cacheRoot, 0o700);
  await mkdir(staging, { recursive: true, mode: 0o700 });
  await writeFile(join(staging, "leftover.txt"), "stale", { mode: 0o600 });
  await writeFile(
    join(staging, CLEANUP_OWNER),
    encodeCleanupOwner({ pid: 999999, path: staging }),
    { mode: 0o600 },
  );
  const bin = await createTestTempDirectory("rea-published-staging-retry-npm-");
  const npmEntry = join(bin, "npm-cli.cjs");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('after-retry-cleanup'); process.exit(0);", { mode: 0o600 });
`,
  );
  const { child, closed } = start([version], {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  });
  const result = await closed;
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("after-retry-cleanup");
  await expect(access(staging)).rejects.toMatchObject({ code: "ENOENT" });
});

it("retries retained staging cleanup left under an obsolete install key", async () => {
  const version = "6.8.0-published-staging-obsolete-key";
  const temp = await createLauncherTemp();
  const obsoleteKey = [
    "0.0.0-obsolete",
    process.platform,
    nativeRuntimeTargetFor(),
    process.arch === "arm64" ? "x64" : "arm64",
    `abi${nodeModuleAbi}`,
    `fmt${installCacheFormat}`,
    hostInstallIdentityFor(),
  ].join("-");
  expect(obsoleteKey).not.toBe(installKeyFor(version));
  const staging = join(temp.cacheRoot, `${obsoleteKey}.staging-999`);
  await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
  if (uid !== undefined) await chmod(temp.cacheRoot, 0o700);
  await mkdir(staging, { recursive: true, mode: 0o700 });
  await writeFile(join(staging, "leftover.txt"), "stale-obsolete", {
    mode: 0o600,
  });
  await writeFile(
    join(staging, CLEANUP_OWNER),
    encodeCleanupOwner({ pid: 999999, path: staging }),
    { mode: 0o600 },
  );
  // Markerless staging for another key must stay (active install).
  const activeStaging = join(temp.cacheRoot, `${obsoleteKey}.staging-1000`);
  await mkdir(activeStaging, { recursive: true, mode: 0o700 });
  await writeFile(join(activeStaging, "active.txt"), "live", { mode: 0o600 });
  const bin = await createTestTempDirectory(
    "rea-published-staging-obsolete-npm-",
  );
  const npmEntry = join(bin, "npm-cli.cjs");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('after-obsolete-cleanup'); process.exit(0);", { mode: 0o600 });
`,
  );
  const { closed } = start([version], {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  });
  const result = await closed;
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("after-obsolete-cleanup");
  await expect(access(staging)).rejects.toMatchObject({ code: "ENOENT" });
  await access(join(activeStaging, "active.txt"));
});

it("retains obsolete same-host and foreign-host ready prefixes across launches", async () => {
  const version = "6.8.0-published-ready-retain";
  const temp = await createLauncherTemp();
  await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
  if (uid !== undefined) await chmod(temp.cacheRoot, 0o700);

  const obsoleteKey = [
    "0.0.0-old-ready",
    process.platform,
    nativeRuntimeTargetFor(),
    process.arch,
    `abi${nodeModuleAbi}`,
    `fmt${installCacheFormat}`,
    hostInstallIdentityFor(),
  ].join("-");
  expect(obsoleteKey).not.toBe(installKeyFor(version));
  const obsoletePrefix = join(temp.cacheRoot, obsoleteKey);
  const obsoleteEntry = join(
    obsoletePrefix,
    "node_modules",
    "rea-agents",
    "scripts",
    "rea.mjs",
  );
  await mkdir(dirname(obsoleteEntry), { recursive: true, mode: 0o700 });
  await writeFile(obsoleteEntry, "process.exit(0);", { mode: 0o600 });
  await writeFile(join(obsoletePrefix, READY_MARKER), "0.0.0-old-ready", {
    mode: 0o600,
  });

  const foreignKey = [
    "0.0.0-foreign-ready",
    process.platform,
    nativeRuntimeTargetFor(),
    process.arch,
    `abi${nodeModuleAbi}`,
    `fmt${installCacheFormat}`,
    "other-host-identity",
  ].join("-");
  const foreignPrefix = join(temp.cacheRoot, foreignKey);
  const foreignEntry = join(
    foreignPrefix,
    "node_modules",
    "rea-agents",
    "scripts",
    "rea.mjs",
  );
  await mkdir(dirname(foreignEntry), { recursive: true, mode: 0o700 });
  await writeFile(foreignEntry, "process.exit(0);", { mode: 0o600 });
  await writeFile(join(foreignPrefix, READY_MARKER), "0.0.0-foreign-ready", {
    mode: 0o600,
  });

  const bin = await createTestTempDirectory("rea-published-ready-retain-npm-");
  const npmEntry = join(bin, "npm-cli.cjs");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('retained-ready'); process.exit(0);", { mode: 0o600 });
`,
  );
  const { closed } = start([version], {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  });
  const result = await closed;
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("retained-ready");
  // Warm clients hold no lease; startup must not delete other ready prefixes.
  await access(join(obsoletePrefix, READY_MARKER));
  await access(join(foreignPrefix, READY_MARKER));
  await access(join(installPrefix(version, temp.temporaryRoot), READY_MARKER));
});

it.skipIf(uid === undefined || process.platform === "win32")(
  "releases the install lock after retained staging cleanup and publishes on the next launch",
  async () => {
    const version = "6.8.0-published-staging-blocked";
    const temp = await createLauncherTemp();
    const staging = join(
      temp.cacheRoot,
      `${installKeyFor(version)}.staging-456`,
    );
    const lockPath = lockPathFor(version, temp.temporaryRoot);
    await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
    await chmod(temp.cacheRoot, 0o700);
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await writeFile(
      join(staging, CLEANUP_OWNER),
      encodeCleanupOwner({ pid: 999999, path: staging }),
      { mode: 0o600 },
    );
    const bin = await createTestTempDirectory(
      "rea-published-staging-blocked-npm-",
    );
    const npmEntry = join(bin, "npm-cli.cjs");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('launch-ok'); process.exit(0);", { mode: 0o600 });
`,
    );
    const env = {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    };
    const first = start([version], env);
    const firstResult = await first.closed;
    expect(firstResult.code).toBe(0);
    expect(firstResult.stdout).toBe("launch-ok");
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    const prefix = installPrefix(version, temp.temporaryRoot);
    await access(join(prefix, READY_MARKER));
    await expect(access(staging)).rejects.toMatchObject({ code: "ENOENT" });
    const second = start([version], env);
    second.child.stdin.end();
    const secondResult = await second.closed;
    expect(secondResult.code).toBe(0);
    expect(secondResult.stdout).toBe("launch-ok");
  },
);

it.skipIf(uid === undefined)(
  "refuses a group/other-writable executable cache entry",
  async () => {
    const version = "6.8.0-published-world-writable";
    const temp = await createLauncherTemp();
    const entry = await seedPublishedRuntime(
      version,
      `process.stdout.write("should-not-run");`,
      temp.temporaryRoot,
    );
    await chmod(entry, 0o666);
    const missingBin = await createTestTempDirectory(
      "rea-published-missing-bin-",
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...temp.env,
      PATH: missingBin,
    };
    delete env.npm_execpath;
    const { child, closed } = start([version], env);
    child.stdin.end();
    const result = await closed;
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /refused an untrusted executable cache: executable cache entry is writable by others/u,
    );
  },
);

it.skipIf(process.platform !== "win32")(
  "accepts a Windows cold install whose files inherit the private directory DACL",
  async () => {
    const version = "6.8.0-published-inherited-file-acl";
    const temp = await createLauncherTemp();
    const prefix = installPrefix(version, temp.temporaryRoot);
    await rm(prefix, { recursive: true, force: true });
    const bin = await createTestTempDirectory(
      "rea-published-inherited-file-acl-npm-",
    );
    const npmEntry = join(bin, "npm-cli.cjs");
    const entry = join(
      prefix,
      "node_modules",
      "rea-agents",
      "scripts",
      "rea.mjs",
    );
    // npm/writeFileSync create the entry without icacls; the ready marker is
    // also written without an explicit protected DACL. Publication must accept
    // those inherited file ACLs once the staging directory is private.
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('inherited-ok'); process.exit(0);", { mode: 0o600 });
`,
    );
    const { closed } = start([version], {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    });
    const result = await closed;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("inherited-ok");
    await access(entry);
    await access(join(prefix, READY_MARKER));
    // Confirm the published files were never given an explicit protected DACL
    // (inheritance remains enabled), matching a real npm cold install.
    for (const target of [entry, join(prefix, READY_MARKER)]) {
      const observed = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$s = [Security.AccessControl.FileSecurity]::new($env:REA_PLUGIN_CACHE_ACL_PATH, 'Access, Owner'); if ($s.AreAccessRulesProtected) { exit 2 }; exit 0`,
        ],
        {
          encoding: "utf8",
          windowsHide: true,
          env: { ...process.env, REA_PLUGIN_CACHE_ACL_PATH: target },
        },
      );
      expect(observed.status, observed.stderr || observed.stdout).toBe(0);
    }
  },
);

it.skipIf(process.platform !== "win32")(
  "refuses a Windows warm cache whose entry grants a foreign SID write access",
  async () => {
    const version = "6.8.0-published-foreign-sid";
    const temp = await createLauncherTemp();
    const entry = await seedPublishedRuntime(
      version,
      `process.stdout.write("should-not-run");`,
      temp.temporaryRoot,
    );
    const user = process.env.USERNAME?.trim();
    expect(user).toBeTruthy();
    // Establish the same user+SYSTEM private DACL applyWindowsPrivateAcl uses,
    // then add LOCAL SERVICE (S-1-5-19) — a named foreign writer the old
    // Everyone/Users display-name check would still accept.
    for (const target of [
      cacheRootFor(temp.temporaryRoot),
      installPrefix(version, temp.temporaryRoot),
      entry,
      join(installPrefix(version, temp.temporaryRoot), READY_MARKER),
    ]) {
      const isFile = target === entry || target.endsWith(READY_MARKER);
      const grant = isFile
        ? [`${user}:F`, "SYSTEM:F"]
        : [`${user}:(OI)(CI)F`, "SYSTEM:(OI)(CI)F"];
      const applied = spawnSync(
        "icacls",
        [
          target,
          "/inheritance:r",
          "/grant:r",
          grant[0]!,
          "/grant:r",
          grant[1]!,
        ],
        { encoding: "utf8", windowsHide: true },
      );
      expect(applied.status, applied.stderr || applied.stdout).toBe(0);
    }
    const foreign = spawnSync(
      "icacls",
      [entry, "/grant", "NT AUTHORITY\\LOCAL SERVICE:F"],
      { encoding: "utf8", windowsHide: true },
    );
    expect(foreign.status, foreign.stderr || foreign.stdout).toBe(0);
    // Pin a failing npm entry so a missed refusal cannot hit the registry.
    const bin = await createTestTempDirectory("rea-published-foreign-sid-bin-");
    const npmEntry = join(bin, "npm-cli.cjs");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
process.stderr.write("controlled npm install failure\\n");
process.exit(1);
`,
    );
    const { child, closed } = start([version], {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    });
    child.stdin.end();
    const result = await closed;
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /refused an untrusted executable cache: executable cache entry is not private to this user/u,
    );
  },
);

it.skipIf(process.platform !== "win32")(
  "ignores cwd-planted Windows helpers during private cache admission",
  async () => {
    const version = "6.8.0-published-cwd-helpers";
    const temp = await createLauncherTemp();
    const prefix = installPrefix(version, temp.temporaryRoot);
    await rm(prefix, { recursive: true, force: true });
    // Bare-name CreateProcess searches the launcher cwd first. Plant broken
    // powershell/icacls stand-ins there; absolute System32 helpers must still
    // admit a cold install (and would fail closed if these were selected).
    await Promise.all(
      ["powershell.exe", "icacls.exe", "taskkill.exe"].map((name) =>
        copyFile(process.execPath, join(temp.temporaryRoot, name)),
      ),
    );
    const bin = await createTestTempDirectory("rea-published-cwd-helpers-npm-");
    const npmEntry = join(bin, "npm-cli.cjs");
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('cwd-helpers-ok'); process.exit(0);", { mode: 0o600 });
`,
    );
    const { closed } = start([version], {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    });
    const result = await closed;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("cwd-helpers-ok");
    await access(join(prefix, READY_MARKER));
  },
);

it("refuses a symlinked cache root without changing the target mode", async () => {
  const version = "6.8.0-published-symlink-root";
  const workspace = await createTestTempDirectory(
    "rea-published-symlink-root-",
  );
  const target = join(workspace, "served");
  await mkdir(target, { mode: 0o755 });
  if (uid !== undefined) await chmod(target, 0o755);
  const temporaryRoot = join(workspace, "tmp");
  await mkdir(temporaryRoot, { mode: 0o700 });
  const linkedRoot = cacheRootFor(temporaryRoot);
  // Windows junctions need no symlink privilege; POSIX ignores the type.
  await symlink(
    target,
    linkedRoot,
    process.platform === "win32" ? "junction" : undefined,
  );
  onTestFinished(async () => {
    await rm(linkedRoot, { force: true });
    if (uid !== undefined) await chmod(target, 0o700).catch(() => undefined);
  });
  const missingBin = await createTestTempDirectory(
    "rea-published-symlink-root-bin-",
  );
  const { child, closed } = start([version], {
    ...process.env,
    PATH: missingBin,
    XDG_CACHE_HOME: temporaryRoot,
    TEMP: temporaryRoot,
    TMP: temporaryRoot,
    TMPDIR: temporaryRoot,
    LOCALAPPDATA: temporaryRoot,
  });
  child.stdin.end();
  const result = await closed;
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toMatch(
    /refused an untrusted executable cache: executable cache root must not be a symlink/u,
  );
  if (uid !== undefined) expect((await lstat(target)).mode & 0o777).toBe(0o755);
});

it("preserves a temporary install prefix that contains spaces as one npm argument", async () => {
  const version = `6.8.0-space-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
  const spacedParent = await createTestTempDirectory(
    "rea-published-space-tmp-",
  );
  const spacedTmp = join(spacedParent, "user temp dir");
  await mkdir(spacedTmp, { recursive: true, mode: 0o700 });
  const spacedRoot = cacheRootFor(spacedTmp);
  const spacedPrefix = installPrefix(version, spacedTmp);
  const bin = await createTestTempDirectory("rea-published-npm-spaces-");
  const npmEntry = join(bin, "selected-npm-entry.cjs");
  await writeFile(
    npmEntry,
    `process.stderr.write("install summary\\n");
process.stderr.write(JSON.stringify({
  argv: process.argv.slice(2),
}));
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.exit(0);", { mode: 0o600 });
`,
  );
  const { child, closed } = start([version], {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    XDG_CACHE_HOME: spacedTmp,
    TEMP: spacedTmp,
    TMP: spacedTmp,
    TMPDIR: spacedTmp,
    LOCALAPPDATA: spacedTmp,
    npm_execpath: npmEntry,
  });
  const result = await closed;
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("install summary");
  const reported = JSON.parse(
    result.stderr.slice(result.stderr.indexOf("{")),
  ) as { argv: string[] };
  const prefixArg = reported.argv[reported.argv.indexOf("--prefix") + 1];
  expect(prefixArg).toEqual(
    expect.stringMatching(
      new RegExp(`${installKeyFor(version)}\\.staging-\\d+$`, "u"),
    ),
  );
  expect(dirname(prefixArg ?? "")).toBe(spacedRoot);
  await access(join(spacedPrefix, READY_MARKER));
});

it.skipIf(process.platform === "win32")(
  "delivers SIGTERM to the in-process runtime shutdown handler",
  async () => {
    const version = "6.8.0-published-sigterm";
    const temp = await createLauncherTemp();
    await seedPublishedRuntime(
      version,
      `
      process.on("SIGTERM", () => {
        process.stderr.write("cleaned");
        process.exit(0);
      });
      process.stdin.resume();
      process.stdout.write("ready");
    `,
      temp.temporaryRoot,
    );
    const missingBin = await createTestTempDirectory(
      "rea-published-missing-bin-",
    );
    const { child, closed } = start([version], {
      ...process.env,
      ...temp.env,
      PATH: missingBin,
    });
    await new Promise<void>((resolve, reject) => {
      child.stdout.once("data", () => resolve());
      child.once("error", reject);
      child.once("exit", () =>
        reject(new Error("runtime exited before readiness")),
      );
    });
    child.kill("SIGTERM");
    expect(await closed).toEqual({
      code: 0,
      signal: null,
      stdout: "ready",
      stderr: "cleaned",
    });
  },
);

it("lets a waiting launcher finish after the holder cancels its install", async () => {
  // Cancelling the lock holder must clear holdLock when cleanup releases the
  // lock; otherwise the post-install cancel branch can delete the waiter's
  // newly claimed lock during allowPendingCancellation yields.
  const version = "6.8.0-published-holder-cancel-waiter";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  const lockPath = lockPathFor(version, temp.temporaryRoot);
  await rm(prefix, { recursive: true, force: true });
  await rm(lockPath, { recursive: true, force: true });
  const workspace = await createTestTempDirectory(
    "rea-published-holder-cancel-waiter-",
  );
  const bin = join(workspace, "bin");
  await mkdir(bin);
  const npmEntry = join(bin, "npm-cli.cjs");
  const counterPath = join(workspace, "install-count");
  const holderStartedPath = join(workspace, "holder-started");
  const waiterStartedPath = join(workspace, "waiter-started");
  await writeFile(counterPath, "0", { mode: 0o600 });
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const counterPath = ${JSON.stringify(counterPath)};
const holderStartedPath = ${JSON.stringify(holderStartedPath)};
const waiterStartedPath = ${JSON.stringify(waiterStartedPath)};
const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const count = Number(readFileSync(counterPath, "utf8")) + 1;
writeFileSync(counterPath, String(count));
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.stdout.write('imported-too-early');", { mode: 0o600 });
writeFileSync(count === 1 ? holderStartedPath : waiterStartedPath, prefix);
if (count === 1) {
  // Holder blocks until the launcher cancels the installer process tree.
  for (;;) sleep(50);
}
writeFileSync(
  entry,
  "process.stdout.write(JSON.stringify({ installs: " + count + " })); process.exit(0);",
  { mode: 0o600 },
);
`,
  );
  const launchEnv = {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  };
  const holder = start([version], launchEnv);
  onTestFinished(async () => {
    if (holder.child.exitCode === null && !holder.child.killed) {
      holder.child.kill("SIGKILL");
      await holder.closed.catch(() => undefined);
    }
  });
  await waitForFile(holderStartedPath);
  const waiter = start([version], launchEnv);
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(waiter.child.exitCode).toBeNull();
  expect(await readFile(counterPath, "utf8")).toBe("1");
  // Cancel the holder while the waiter is blocked on the live lease.
  holder.child.stdin.end();
  if (holder.child.pid !== undefined)
    await waitForProcessExit(holder.child.pid, "cancelled holder");
  const holderResult = await holder.closed;
  expect(holderResult.code).toBe(0);
  expect(holderResult.stdout).toBe("");
  const waiterStaging = (await waitForFile(waiterStartedPath)).trim();
  expect(basename(waiterStaging)).toMatch(stagingNamePattern(version));
  const waiterResult = await waiter.closed;
  expect(waiterResult.code).toBe(0);
  expect(waiterResult.stdout).toBe(JSON.stringify({ installs: 2 }));
  expect(waiterResult.stdout).not.toContain("imported-too-early");
  expect(await readFile(counterPath, "utf8")).toBe("2");
  await access(join(prefix, READY_MARKER));
  await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("cancels a cold-start lock wait when MCP stdin closes", async () => {
  const version = "6.8.0-published-stdin-cancel";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  const lockPath = lockPathFor(version, temp.temporaryRoot);
  await rm(prefix, { recursive: true, force: true });
  await rm(lockPath, { recursive: true, force: true });
  const workspace = await createTestTempDirectory(
    "rea-published-stdin-cancel-",
  );
  const bin = join(workspace, "bin");
  await mkdir(bin);
  const npmEntry = join(bin, "npm-cli.cjs");
  const startedPath = join(workspace, "started");
  const releasePath = join(workspace, "release");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const startedPath = ${JSON.stringify(startedPath)};
const releasePath = ${JSON.stringify(releasePath)};
const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
writeFileSync(startedPath, "go");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.exitCode = 0;", { mode: 0o600 });
for (;;) {
  try {
    readFileSync(releasePath);
    break;
  } catch {
    sleep(50);
  }
}
`,
  );
  const launchEnv = {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  };
  const holder = start([version], launchEnv);
  onTestFinished(async () => {
    // Release the fixture installer; start()'s teardown owns cancellation.
    await writeFile(releasePath, "go", { mode: 0o600 }).catch(() => undefined);
  });
  await waitForFile(startedPath);
  const waiter = start([version], launchEnv);
  await new Promise((resolve) => setTimeout(resolve, 150));
  // Handshake bytes must survive acquisition handoff; EOF alone cancels.
  waiter.child.stdin.write('{"jsonrpc":"2.0","id":"cancel-wait"}\n');
  waiter.child.stdin.end();
  if (waiter.child.pid !== undefined)
    await waitForProcessExit(waiter.child.pid, "cancelled waiter");
  const waiterResult = await waiter.closed;
  expect(waiterResult.code).toBe(0);
  expect(waiterResult.stdout).toBe("");
  // Holder is still installing; stdin-close must not wait on that work.
  expect(holder.child.exitCode).toBeNull();
  await writeFile(releasePath, "go", { mode: 0o600 });
  holder.child.stdin.end();
  const holderResult = await holder.closed;
  expect(holderResult.code).toBe(0);
});

it("cancels a cold-start install when MCP stdin errors", async () => {
  // Transport failures on stdin must cancel through observeAcquisitionCancel so
  // a detached npm tree and install lock are finalized instead of escaping as
  // an uncaughtException (same ownership as ownStdioStartupInput's error path).
  const version = "6.8.0-published-stdin-error";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  const lockPath = lockPathFor(version, temp.temporaryRoot);
  await rm(prefix, { recursive: true, force: true });
  await rm(lockPath, { recursive: true, force: true });
  const workspace = await createTestTempDirectory("rea-published-stdin-error-");
  const bin = join(workspace, "bin");
  await mkdir(bin);
  const npmEntry = join(bin, "npm-cli.cjs");
  const pidPath = join(workspace, "npm.pid");
  const childPidPath = join(workspace, "npm-child.pid");
  const triggerPath = join(workspace, "emit-stdin-error");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const lifecycle = spawn(
  process.execPath,
  ["-e", "setInterval(() => {}, 1000);"],
  { stdio: "ignore" },
);
writeFileSync(${JSON.stringify(childPidPath)}, String(lifecycle.pid));
writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
setInterval(() => {}, 1000);
`,
  );
  const wrapper = join(workspace, "stdin-error-launcher.mjs");
  await writeFile(
    wrapper,
    `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { setInterval as every } from "node:timers";

const triggerPath = ${JSON.stringify(triggerPath)};
const fakeStdin = new PassThrough();
Object.defineProperty(process, "stdin", {
  configurable: true,
  enumerable: true,
  value: fakeStdin,
});
const poll = every(() => {
  try {
    readFileSync(triggerPath);
    clearInterval(poll);
    fakeStdin.emit(
      "error",
      Object.assign(new Error("read EIO"), { code: "EIO" }),
    );
  } catch {
    // Wait until the test asks for the transport failure.
  }
});
poll.unref?.();
await import(${JSON.stringify(pathToFileURL(launcher).href)});
`,
    { mode: 0o700 },
  );

  const child = spawn(process.execPath, [wrapper, version], {
    cwd: temp.env.TMPDIR ?? tmpdir(),
    env: {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    },
    stdio: "pipe",
  });
  const closed = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code, signal) =>
      resolve({ code, signal, stdout, stderr }),
    );
  });
  onTestFinished(async () => {
    if (child.exitCode === null && !child.killed) {
      forceStopLauncherTree(child);
      await closed.catch(() => undefined);
    }
  });

  const npmPid = Number.parseInt((await waitForFile(pidPath)).trim(), 10);
  const lifecyclePid = Number.parseInt(
    (await waitForFile(childPidPath)).trim(),
    10,
  );
  expect(npmPid).toBeGreaterThan(0);
  expect(lifecyclePid).toBeGreaterThan(0);

  await writeFile(triggerPath, "eio", { mode: 0o600 });
  if (child.pid !== undefined)
    await waitForProcessExit(child.pid, "stdin-error cancelled launcher");
  const result = await closed;
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).not.toMatch(/uncaughtException|UnhandledError/iu);
  await waitForProcessExit(npmPid, "npm installer");
  await waitForProcessExit(lifecyclePid, "npm lifecycle child");
  await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("cancels the first cold-start lock claim when MCP stdin closes during a slow claim", async () => {
  // Acquisition cancel must be installed before the first claimInstallLock so
  // a delayed post-bind verify (Windows ACL can take tens of seconds) still
  // releases the lock when the client disconnects mid-claim.
  const version = "6.8.0-published-first-claim-cancel";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  const lockPath = lockPathFor(version, temp.temporaryRoot);
  await rm(prefix, { recursive: true, force: true });
  await rm(lockPath, { recursive: true, force: true });
  const workspace = await createTestTempDirectory(
    "rea-published-first-claim-cancel-",
  );
  const claimStartedPath = join(workspace, "claim-started");
  const bin = join(workspace, "bin");
  await mkdir(bin);
  const npmEntry = join(bin, "npm-cli.cjs");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
process.stderr.write("npm should not run after first-claim cancel\\n");
process.exit(1);
`,
  );

  const claimDelayMs = 400;
  const launcherSource = await readFile(launcher, "utf8");
  const delayedClaim = launcherSource.replace(
    "const server = await bindLockLease(lockPath);\n  try {\n    ensureVerifiedInstallLock(lockPath);",
    `const server = await bindLockLease(lockPath);\n  try {\n    writeFileSync(${JSON.stringify(claimStartedPath)}, "bound", { mode: 0o600 });\n    await new Promise((resolve) => setTimeout(resolve, ${String(claimDelayMs)}));\n    ensureVerifiedInstallLock(lockPath);`,
  );
  expect(delayedClaim).not.toBe(launcherSource);
  const fixtureLauncher = join(
    dirname(launcher),
    `.fixture-first-claim-cancel-${String(process.pid)}.mjs`,
  );
  await writeFile(fixtureLauncher, delayedClaim, { mode: 0o600 });
  onTestFinished(async () => {
    await rm(fixtureLauncher, { force: true });
  });

  const child = spawn(process.execPath, [fixtureLauncher, version], {
    cwd: temp.env.TMPDIR ?? tmpdir(),
    env: {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    },
    stdio: "pipe",
  });
  const closed = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code, signal) =>
      resolve({ code, signal, stdout, stderr }),
    );
  });
  onTestFinished(async () => {
    if (child.exitCode === null && !child.killed) {
      child.kill("SIGKILL");
      await closed.catch(() => undefined);
    }
  });

  await waitForFile(claimStartedPath);
  // EOF during the delayed post-bind verify must be observed by the
  // acquisition cancel installed before the first claim, then release the lock
  // instead of proceeding to npm once the claim returns.
  child.stdin?.end();
  if (child.pid !== undefined)
    await waitForProcessExit(child.pid, "first-claim cancelled launcher");
  const result = await closed;
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).not.toContain("npm should not run");
  await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("cancels a cold-start lock wait when MCP stdin exceeds the stdio buffer capacity", async () => {
  // Oversized stdin during cold-start lock wait must cancel before the
  // capacity guard is exhausted; chunked writes exercise retained buffering.
  expect(STDIO_DEFAULT_MAX_BUFFER_SIZE).toBe(10 * 1024 * 1024);
  const version = "6.8.0-published-stdin-capacity";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  const lockPath = lockPathFor(version, temp.temporaryRoot);
  await rm(prefix, { recursive: true, force: true });
  await rm(lockPath, { recursive: true, force: true });
  const workspace = await createTestTempDirectory(
    "rea-published-stdin-capacity-",
  );
  const bin = join(workspace, "bin");
  await mkdir(bin);
  const npmEntry = join(bin, "npm-cli.cjs");
  const startedPath = join(workspace, "started");
  const releasePath = join(workspace, "release");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const startedPath = ${JSON.stringify(startedPath)};
const releasePath = ${JSON.stringify(releasePath)};
const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
writeFileSync(startedPath, "go");
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "process.exitCode = 0;", { mode: 0o600 });
for (;;) {
  try {
    readFileSync(releasePath);
    break;
  } catch {
    sleep(50);
  }
}
`,
  );
  const launchEnv = {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  };
  const holder = start([version], launchEnv);
  onTestFinished(async () => {
    // Release the fixture installer; start()'s teardown owns cancellation.
    await writeFile(releasePath, "go", { mode: 0o600 }).catch(() => undefined);
  });
  await waitForFile(startedPath);
  const waiter = start([version], launchEnv);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const oversized = Buffer.alloc(STDIO_DEFAULT_MAX_BUFFER_SIZE + 1, 0x61);
  for (let offset = 0; offset < oversized.byteLength;) {
    const chunk = oversized.subarray(offset, offset + 64 * 1024);
    offset += chunk.byteLength;
    const stdin = waiter.child.stdin;
    if (!stdin.write(chunk))
      await new Promise<void>((resolve) => stdin.once("drain", resolve));
  }
  if (waiter.child.pid !== undefined)
    await waitForProcessExit(waiter.child.pid, "capacity-limited waiter");
  const waiterResult = await waiter.closed;
  expect(waiterResult.code).toBe(1);
  expect(waiterResult.stdout).toBe("");
  expect(waiterResult.stderr).toContain(
    "MCP input exceeded the stdio buffer capacity before startup completed.",
  );
  expect(holder.child.exitCode).toBeNull();
  await writeFile(releasePath, "go", { mode: 0o600 });
  holder.child.stdin.end();
  const holderResult = await holder.closed;
  expect(holderResult.code).toBe(0);
});

it("replays buffered MCP stdin to the in-process runtime after acquisition", async () => {
  const version = "6.8.0-published-stdin-handoff";
  const temp = await createLauncherTemp();
  const prefix = installPrefix(version, temp.temporaryRoot);
  await rm(prefix, { recursive: true, force: true });
  const workspace = await createTestTempDirectory(
    "rea-published-stdin-handoff-",
  );
  const bin = join(workspace, "bin");
  await mkdir(bin);
  const npmEntry = join(bin, "npm-cli.cjs");
  const startedPath = join(workspace, "started");
  const releasePath = join(workspace, "release");
  await writeFile(
    npmEntry,
    `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const startedPath = ${JSON.stringify(startedPath)};
const releasePath = ${JSON.stringify(releasePath)};
const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
writeFileSync(startedPath, "go");
for (;;) {
  try {
    readFileSync(releasePath);
    break;
  } catch {
    sleep(20);
  }
}
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const entry = join(prefix, "node_modules", "rea-agents", "scripts", "rea.mjs");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(
  entry,
  // data listener (not pipe): pipe() resumes stdin and would mask a paused
  // handoff. Do not resume here — the launcher must resume once this
  // transport owns the stream, matching deferred serveStdio.
  \`process.stdout.write("stdin handoff runtime\\\\n");
process.stdin.on("data", (chunk) => {
  process.stdout.write(chunk);
});
process.stdin.on("end", () => { process.exitCode = 0; });
\`,
  { mode: 0o600 },
);
`,
  );
  const { child, closed } = start([version], {
    ...process.env,
    ...temp.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    npm_execpath: npmEntry,
  });
  let stdout = "";
  child.stdout.on("data", (bytes: Buffer) => {
    stdout += bytes.toString();
  });
  await waitForFile(startedPath);
  const handshake = '{"jsonrpc":"2.0","id":"handoff"}\n';
  const followUp = '{"jsonrpc":"2.0","id":"follow-up"}\n';
  // Fragmented writes exercise the coalescing tail flush on handoff; pipe
  // delivery may coalesce, but the retained partial block must still replay.
  for (const byte of Buffer.from(handshake)) {
    const stdin = child.stdin;
    if (!stdin.write(Buffer.from([byte])))
      await new Promise<void>((resolve) => stdin.once("drain", resolve));
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  await writeFile(releasePath, "go", { mode: 0o600 });
  // Runtime banner proves the entry started while stdin may still be paused.
  await expect
    .poll(() => stdout.includes("stdin handoff runtime\n"))
    .toBe(true);
  // Unshifted acquisition bytes must reach the data listener without pipe().
  await expect.poll(() => stdout.includes(handshake)).toBe(true);
  child.stdin.write(followUp);
  await expect.poll(() => stdout.includes(followUp)).toBe(true);
  child.stdin.end();
  const result = await closed;
  expect(result.code, result.stderr).toBe(0);
  expect(stdout).toBe(`stdin handoff runtime\n${handshake}${followUp}`);
});

describe.skipIf(process.platform === "win32")(
  "startup retained staging cancellation",
  () => {
    it("defers SIGTERM through retained staging cleanup retry", async () => {
      const version = "6.8.0-published-staging-retry-sigterm";
      const temp = await createLauncherTemp();
      const staging = join(
        temp.cacheRoot,
        `${installKeyFor(version)}.staging-4242`,
      );
      await mkdir(temp.cacheRoot, { recursive: true, mode: 0o700 });
      if (uid !== undefined) await chmod(temp.cacheRoot, 0o700);
      await mkdir(staging, { recursive: true, mode: 0o700 });
      await writeFile(
        join(staging, CLEANUP_OWNER),
        encodeCleanupOwner({ pid: 999999, path: staging }),
        { mode: 0o600 },
      );
      await writeFile(join(staging, "residue"), "x", { mode: 0o600 });
      const workspace = await createTestTempDirectory(
        "rea-published-staging-retry-sigterm-",
      );
      const bin = join(workspace, "bin");
      await mkdir(bin);
      const npmEntry = join(bin, "npm-cli.cjs");
      const npmStarted = join(workspace, "npm-started");
      const cleanupReady = join(workspace, "cleanup-ready");
      const cleanupRelease = join(workspace, "cleanup-release");
      const cleanupHold = fileURLToPath(
        new URL(
          "../../fixtures/pluginStartupStagingCleanupHold.mjs",
          import.meta.url,
        ),
      );
      await writeFile(
        npmEntry,
        `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(npmStarted)}, "started", { mode: 0o600 });
setInterval(() => {}, 1000);
`,
      );
      const { child, closed } = start([version], {
        ...process.env,
        ...temp.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        npm_execpath: npmEntry,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${cleanupHold}`]
          .filter(Boolean)
          .join(" "),
        REA_TEST_PLUGIN_STAGING_CLEANUP_READY_PATH: cleanupReady,
        REA_TEST_PLUGIN_STAGING_CLEANUP_RELEASE_PATH: cleanupRelease,
      });
      // Hold is inside retained-staging rmSync after cancel ownership is
      // installed; signal first, then release so pending SIGTERM is delivered
      // on the post-cleanup yield instead of racing past cancel.release().
      await waitForFile(cleanupReady);
      if (child.exitCode === null) child.kill("SIGTERM");
      await writeFile(cleanupRelease, "release", { mode: 0o600 });
      const result = await closed;
      expect(result.code).toBe(143);
      expect(result.stdout).toBe("");
      await expect(access(npmStarted)).rejects.toMatchObject({
        code: "ENOENT",
      });
      // Cleanup either finished under cancel ownership or re-marked the residue
      // for a later retry; unmarked leftovers must not remain.
      const leftover = (await readdir(temp.cacheRoot).catch(() => [])).filter(
        (name) => stagingNamePattern(version).test(name),
      );
      for (const name of leftover) {
        await access(join(temp.cacheRoot, name, CLEANUP_OWNER));
      }
      // Unsignalled control: startup retry clears any still-marked residue.
      await seedPublishedRuntime(
        version,
        "process.stdout.write('control-ok'); process.exit(0);",
        temp.temporaryRoot,
      );
      const control = start([version], {
        ...process.env,
        ...temp.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        npm_execpath: npmEntry,
      });
      control.child.stdin.end();
      const controlResult = await control.closed;
      expect(controlResult.code).toBe(0);
      expect(controlResult.stdout).toBe("control-ok");
      const after = (await readdir(temp.cacheRoot).catch(() => [])).filter(
        (name) => stagingNamePattern(version).test(name),
      );
      expect(after).toEqual([]);
    });
  },
);

describe.skipIf(process.platform === "win32")("installer cancellation", () => {
  it("defers SIGTERM through failed-install staging cleanup and lock release", async () => {
    const version = "6.8.0-published-cleanup-finalization-sigterm";
    const temp = await createLauncherTemp();
    const prefix = installPrefix(version, temp.temporaryRoot);
    const lockPath = lockPathFor(version, temp.temporaryRoot);
    await rm(prefix, { recursive: true, force: true });
    const workspace = await createTestTempDirectory(
      "rea-published-cleanup-finalization-",
    );
    const bin = join(workspace, "bin");
    await mkdir(bin);
    const npmEntry = join(bin, "npm-cli.cjs");
    const failedPath = join(workspace, "install-failed");
    const cleanupReady = join(workspace, "cleanup-ready");
    const cleanupRelease = join(workspace, "cleanup-release");
    const cleanupHold = fileURLToPath(
      new URL(
        "../../fixtures/pluginStartupStagingCleanupHold.mjs",
        import.meta.url,
      ),
    );
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const staging = process.argv[process.argv.indexOf("--prefix") + 1];
mkdirSync(join(staging, "partial"), { recursive: true, mode: 0o700 });
writeFileSync(join(staging, "partial", "residue"), "x", { mode: 0o600 });
writeFileSync(${JSON.stringify(failedPath)}, staging, { mode: 0o600 });
process.exit(1);
`,
    );
    const { child, closed } = start([version], {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${cleanupHold}`]
        .filter(Boolean)
        .join(" "),
      REA_TEST_PLUGIN_STAGING_CLEANUP_READY_PATH: cleanupReady,
      REA_TEST_PLUGIN_STAGING_CLEANUP_RELEASE_PATH: cleanupRelease,
    });
    const stagingPrefix = (await waitForFile(failedPath)).trim();
    expect(basename(stagingPrefix)).toMatch(stagingNamePattern(version));
    // Hold is inside failed-install removeStaging's rmSync (installer cleanup
    // owner marker present) after cancel ownership is installed; signal first,
    // then release so pending SIGTERM is delivered on the post-cleanup yield
    // instead of racing past cancel.release().
    await waitForFile(cleanupReady);
    if (child.exitCode === null) child.kill("SIGTERM");
    await writeFile(cleanupRelease, "release", { mode: 0o600 });
    const result = await closed;
    expect(result.code).toBe(143);
    expect(result.stdout).toBe("");
    await expect(access(stagingPrefix)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    const leftover = (await readdir(temp.cacheRoot).catch(() => [])).filter(
      (name) => stagingNamePattern(version).test(name),
    );
    expect(leftover).toEqual([]);
  });

  it.each([
    ["terminates an in-flight npm install and its child on SIGTERM", false],
    ["force-stops an npm install and its child that ignore SIGTERM", true],
  ] as const)("%s", async (_name, ignoreTerm) => {
    const version = `6.8.0-published-install-sigterm-${ignoreTerm ? "forced" : "graceful"}`;
    const temp = await createLauncherTemp();
    const prefix = installPrefix(version, temp.temporaryRoot);
    const lockPath = lockPathFor(version, temp.temporaryRoot);
    await rm(prefix, { recursive: true, force: true });
    const workspace = await createTestTempDirectory(
      "rea-published-install-sigterm-",
    );
    const bin = join(workspace, "bin");
    await mkdir(bin);
    const npmEntry = join(bin, "npm-cli.cjs");
    const pidPath = join(workspace, "npm.pid");
    const childPidPath = join(workspace, "npm-child.pid");
    const holdOpen = `${ignoreTerm ? 'process.on("SIGTERM", () => {});' : ""}setInterval(() => {}, 1000);`;
    await writeFile(
      npmEntry,
      `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const lifecycle = spawn(
  process.execPath,
  ["-e", ${JSON.stringify(holdOpen)}],
  { stdio: "ignore" },
);
writeFileSync(${JSON.stringify(childPidPath)}, String(lifecycle.pid));
writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
${holdOpen}
`,
    );
    const { child, closed } = start([version], {
      ...process.env,
      ...temp.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      npm_execpath: npmEntry,
    });
    const npmPid = Number.parseInt((await waitForFile(pidPath)).trim(), 10);
    const lifecyclePid = Number.parseInt(
      (await waitForFile(childPidPath)).trim(),
      10,
    );
    expect(npmPid).toBeGreaterThan(0);
    expect(lifecyclePid).toBeGreaterThan(0);
    // Lease sockets use a length-checked owner-private root under the admitted
    // cache so long cache parents still fit the host sun_path budget (Darwin
    // 103 / Linux 107). The same digest keys Windows pipe names so long TEMP
    // prefixes cannot collide.
    const lockKey = createHash("sha256")
      .update(lockPath)
      .digest("hex")
      .slice(0, 32);
    const siblingLockPath = `${lockPath}-sibling`;
    const siblingKey = createHash("sha256")
      .update(siblingLockPath)
      .digest("hex")
      .slice(0, 32);
    expect(lockKey).not.toBe(siblingKey);
    expect(Buffer.from(lockPath).toString("base64url").slice(0, 80)).toBe(
      Buffer.from(siblingLockPath).toString("base64url").slice(0, 80),
    );
    const leaseDirectoryName =
      uid === undefined ? "rea-mcp-l" : `rea-mcp-l-${uid}`;
    const preferredLeaseSocket = join(
      temp.cacheRoot,
      leaseDirectoryName,
      `${lockKey}.sock`,
    );
    const leaseSocket =
      Buffer.byteLength(preferredLeaseSocket, "utf8") <=
      posixLeaseSocketPathLimit
        ? preferredLeaseSocket
        : join("/tmp", leaseDirectoryName, `${lockKey}.sock`);
    expect(join(lockPath, "lease.sock").length).toBeGreaterThan(
      posixLeaseSocketPathLimit,
    );
    expect(Buffer.byteLength(leaseSocket, "utf8")).toBeLessThanOrEqual(
      posixLeaseSocketPathLimit,
    );
    await access(leaseSocket);
    child.kill("SIGTERM");
    const result = await closed;
    expect(result.code).toBe(143);
    expect(result.stdout).toBe("");
    await waitForProcessExit(npmPid, "npm installer");
    await waitForProcessExit(lifecyclePid, "npm lifecycle child");
    await rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
  });
});

describe.skipIf(process.platform !== "win32")(
  "Windows installer cancellation",
  () => {
    it("terminates an in-flight npm install tree before releasing the lock", async () => {
      const version = "6.8.0-published-install-taskkill";
      const temp = await createLauncherTemp();
      const prefix = installPrefix(version, temp.temporaryRoot);
      const lockPath = lockPathFor(version, temp.temporaryRoot);
      await rm(prefix, { recursive: true, force: true });
      const workspace = await createTestTempDirectory(
        "rea-published-install-taskkill-",
      );
      const bin = join(workspace, "bin");
      await mkdir(bin);
      const npmEntry = join(bin, "npm-cli.cjs");
      const pidPath = join(workspace, "npm.pid");
      const childPidPath = join(workspace, "npm-child.pid");
      await writeFile(
        npmEntry,
        `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const lifecycle = spawn(
  process.execPath,
  ["-e", "setInterval(() => {}, 1000);"],
  { stdio: "ignore", detached: true, windowsHide: true },
);
lifecycle.unref();
writeFileSync(${JSON.stringify(childPidPath)}, String(lifecycle.pid));
writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
setInterval(() => {}, 1000);
`,
      );
      const { child, closed } = start([version], {
        ...process.env,
        ...temp.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        npm_execpath: npmEntry,
      });
      const npmPid = Number.parseInt((await waitForFile(pidPath)).trim(), 10);
      const lifecyclePid = Number.parseInt(
        (await waitForFile(childPidPath)).trim(),
        10,
      );
      expect(npmPid).toBeGreaterThan(0);
      expect(lifecyclePid).toBeGreaterThan(0);
      // Windows child.kill("SIGTERM") force-terminates Node and skips the
      // launcher’s taskkill handler (see mcpHttpShutdown). Cancel through the
      // supported stdin-EOF path instead; expect its zero status while the
      // launcher still owns installer-tree cleanup.
      child.stdin.end();
      const result = await closed;
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      await waitForProcessExit(npmPid, "npm installer");
      await waitForProcessExit(lifecyclePid, "npm lifecycle child");
      await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  },
);
