#!/usr/bin/env node
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { bindVerifierCommandInterruption } from "../../lib/verifier-command-interruption.mjs";
import { createVerifierCommands } from "../../lib/verify-commands.mjs";
import { sha256File } from "../../lib/verifier-file-sha256.mjs";
import { VerifierFixture } from "../../lib/verifier-fixture.mjs";
import {
  createVerifierRun,
  finalizeVerifierFixtureRun,
} from "../../lib/verifier-run.mjs";
import {
  GUEST_MANIFEST_SCRIPT,
  assertIsolation,
  comparableManifest,
  manifestDifferences,
  parseGuestManifest,
} from "./macos-vm-manifest.mjs";

if (process.argv.length !== 2)
  throw new Error("Usage: node scripts/verify/apple/macos-vm.mjs");
if (process.platform !== "darwin" || process.arch !== "arm64")
  throw new Error("macOS VM verification requires an Apple-silicon macOS host");
const base = process.env.REA_MACOS_VM_BASE;
if (!base)
  throw new Error(
    "Set REA_MACOS_VM_BASE to the name of the prepared Tart base VM; see docs/testing-lanes.md",
  );

const run = createVerifierRun();
const fixture = await VerifierFixture.open({ prefix: "rea-macos-vm-" });
const commands = await createVerifierCommands();
const commandInterruption = bindVerifierCommandInterruption(commands);

const tart = async (args, timeout, { exec } = commandInterruption) => {
  const env = { ...process.env, TART_NO_AUTO_PRUNE: "1" };
  return (await exec("tart", args, { timeout, env })).stdout;
};
const listVms = async (owner) =>
  JSON.parse(await tart(["list", "--format", "json"], 30_000, owner));
const manifestSha256 = (manifest) =>
  createHash("sha256")
    .update(JSON.stringify(comparableManifest(manifest)))
    .digest("hex");

const prefix = `rea-vm-${run.run_id}-`;
const aborts = [];
const runs = [];

const restore = async (index) => {
  const clone = `${prefix}${index}`;
  await tart(["clone", base, clone], 600_000);
  const controller = new AbortController();
  aborts.push(controller);
  let exited;
  const running = commands
    .exec("tart", ["run", "--no-graphics", clone], {
      timeout: 900_000,
      signal: controller.signal,
    })
    .then(
      () => ({}),
      (error) => ({ error }),
    );
  runs.push(running);
  void running.then((result) => (exited = result));
  const deadline = Date.now() + 180_000;
  for (let lastError; ; await delay(2_000)) {
    commandInterruption.throwIfInterrupted();
    if (exited !== undefined)
      throw new Error(`tart run exited before ${clone} was ready`, {
        cause: exited.error,
      });
    try {
      await tart(["exec", clone, "/usr/bin/true"], 15_000);
      break;
    } catch (cause) {
      lastError = cause;
    }
    if (Date.now() > deadline)
      throw new Error(`${clone} was not ready within 180 s`, {
        cause: lastError,
      });
  }
  const manifest = parseGuestManifest(
    await tart(
      ["exec", clone, "/bin/zsh", "-c", GUEST_MANIFEST_SCRIPT],
      120_000,
    ),
  );
  await tart(["stop", clone], 120_000);
  await running;
  await tart(["delete", clone], 120_000);
  return { clone, manifest };
};

const closeCommands = async () => {
  const cleanup = { exec: commands.exec.bind(commands) };
  try {
    for (const controller of aborts) controller.abort();
    await Promise.all(runs);
    for (const entry of await listVms(cleanup)) {
      if (!entry.Name.startsWith(prefix)) continue;
      if (entry.State !== "stopped")
        await tart(["stop", entry.Name], 120_000, cleanup);
      await tart(["delete", entry.Name], 120_000, cleanup);
    }
  } finally {
    await commands.close();
  }
};

let report;
let primaryFailure;
try {
  const tartVersion = (await tart(["--version"], 30_000)).trim();
  const entry = (await listVms()).find(({ Name }) => Name === base);
  if (entry?.Source !== "local" || entry.State !== "stopped")
    throw new Error(
      `Base VM ${base} must be local and stopped; observed ${JSON.stringify(entry ?? null)}`,
    );
  const baseDirectory = join(
    process.env.TART_HOME ?? join(homedir(), ".tart"),
    "vms",
    base,
  );
  const baseSha256 = {};
  for (const file of ["config.json", "nvram.bin", "disk.img"])
    baseSha256[file] = await commandInterruption.untilInterrupted(
      sha256File(join(baseDirectory, file)),
    );
  const restores = [await restore(1), await restore(2)];
  const differences = manifestDifferences(
    comparableManifest(restores[0].manifest),
    comparableManifest(restores[1].manifest),
  );
  const { macos, guest_agent_version } = restores[0].manifest;
  report = {
    tart_version: tartVersion,
    base: { name: base, sha256: baseSha256 },
    macos,
    guest_agent_version,
    restores: restores.map(({ clone, manifest }) => ({
      clone,
      manifest_sha256: manifestSha256(manifest),
    })),
    differences,
  };
  await writeFile(
    join(fixture.path, "report.json"),
    JSON.stringify(
      { ...report, manifests: restores.map(({ manifest }) => manifest) },
      null,
      2,
    ),
  );
  for (const { manifest } of restores) assertIsolation(manifest);
  if (differences.length > 0)
    throw new Error(`Restores differ at: ${differences.join(", ")}`);
} catch (cause) {
  primaryFailure = cause;
}

const completed = await finalizeVerifierFixtureRun({
  run,
  workspaceFixture: fixture,
  closeCommands,
  commandInterruption,
  primaryFailure,
  label: "macOS VM",
});
console.log(JSON.stringify({ ...completed, ...report }, null, 2));
