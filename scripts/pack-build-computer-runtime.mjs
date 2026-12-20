#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { npmInvocation } from "./lib/npm-invocation.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const run = (command, args, cwd) => {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} failed with status ${String(result.status)}`,
    );
};

const [destination, mode] = process.argv.slice(2);
if (destination === undefined || !destination.endsWith(".tar.xz")) {
  process.stderr.write(
    "Usage: node scripts/pack-build-computer-runtime.mjs <archive.tar.xz>\n",
  );
  process.exit(2);
}
const archive = resolve(destination);
async function withTemporaryDirectory(prefix, action) {
  const directory = await mkdtemp(prefix);
  const errors = [];
  try {
    return await action(directory);
  } catch (error) {
    errors.push(error);
    throw error;
  } finally {
    try {
      await rm(directory, { recursive: true, force: true });
    } catch (cleanup) {
      throw new AggregateError(
        [...errors, cleanup],
        `Could not remove ${directory}`,
      );
    }
  }
}

await withTemporaryDirectory(
  join(tmpdir(), "rea-build-runtime-"),
  async (work) => {
    const pack = npmInvocation(
      ["pack", "--pack-destination", work],
      process.env,
    );
    run(pack.command, pack.arguments, root);
    const [packed] = (await readdir(work)).filter((name) =>
      name.endsWith(".tgz"),
    );
    if (packed === undefined) throw new Error("npm pack wrote no .tgz");
    run("tar", ["-xzf", packed], work);
    const runtime = join(work, "rea-prod");
    await rename(join(work, "package"), runtime);
    await copyFile(
      join(root, "package-lock.json"),
      join(runtime, "package-lock.json"),
    );
    const install = npmInvocation(
      ["ci", "--omit=dev", "--omit=optional"],
      process.env,
    );
    run(install.command, install.arguments, runtime);
    async function compress(pending) {
      run("tar", ["-cJf", pending, "-C", work, "rea-prod"], work);
      const size = (await stat(pending)).size;
      if (size === 0) throw new Error("tar produced an empty runtime archive");
      return size;
    }
    // Desktop setup already owns a disposable path and publishes it after cancellation checks.
    const size =
      mode === "--owned-partial"
        ? await compress(archive)
        : await withTemporaryDirectory(
            join(dirname(archive), ".rea-pack-"),
            async (staging) => {
              const pending = join(staging, "runtime.tar.xz");
              const bytes = await compress(pending);
              await rename(pending, archive);
              return bytes;
            },
          );
    process.stdout.write(
      `${archive} (${(size / 1024 / 1024).toFixed(1)} MiB): set REA_BUILD_COMPUTER_REA_ARCHIVE to it.\n`,
    );
  },
);
