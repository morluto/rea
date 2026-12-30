#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const output = join(root, "native", "linux", "build");
const { version } = JSON.parse(
  await readFile(join(root, "package.json"), "utf8"),
);

if (process.platform !== "linux")
  throw new Error("The process observer builds only on Linux.");
await mkdir(output, { recursive: true });
const artifact = `rea-process-observer-${process.arch}`;
const compiler = process.env.CC ?? "cc";
const built = spawnSync(
  compiler,
  [
    "-std=gnu17",
    "-O2",
    "-static",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-o",
    join(output, artifact),
    join(root, "native", "linux", "src", "process_observer.c"),
  ],
  { encoding: "utf8", timeout: 120_000 },
);
if (built.error !== undefined) throw built.error;
if (built.status !== 0)
  throw new Error(`Process observer build failed: ${built.stderr}`);
const manifest = {
  protocolVersion: 2,
  packageVersion: version,
  architecture: process.arch,
  artifact,
  artifactSha256: createHash("sha256")
    .update(await readFile(join(output, artifact)))
    .digest("hex"),
};
await writeFile(
  join(output, "manifest.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
