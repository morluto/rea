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

const [destination] = process.argv.slice(2);
if (destination === undefined || !destination.endsWith(".tar.xz")) {
  process.stderr.write(
    "Usage: node scripts/pack-build-computer-runtime.mjs <archive.tar.xz>\n",
  );
  process.exit(2);
}
const archive = resolve(destination);
const work = await mkdtemp(join(tmpdir(), "rea-build-runtime-"));
try {
  const pack = npmInvocation(["pack", "--pack-destination", work], process.env);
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
  const staging = await mkdtemp(join(dirname(archive), ".rea-pack-"));
  let size;
  try {
    const pending = join(staging, "runtime.tar.xz");
    run("tar", ["-cJf", pending, "-C", work, "rea-prod"], work);
    size = (await stat(pending)).size;
    if (size === 0) throw new Error("tar produced an empty runtime archive");
    await rename(pending, archive);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  process.stdout.write(
    `${archive} (${(size / 1024 / 1024).toFixed(1)} MiB): set REA_BUILD_COMPUTER_REA_ARCHIVE to it.\n`,
  );
} finally {
  await rm(work, { recursive: true, force: true });
}
