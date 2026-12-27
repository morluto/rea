import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

import manifest from "../../package.json" with { type: "json" };
import npmArchive from "./npm-toolchain-integrity.json" with { type: "json" };

const { packageManager } = manifest;
const version = /^npm@(\d+\.\d+\.\d+)$/u.exec(packageManager)?.[1];
const parent = process.argv[2];
if (!parent || version === undefined)
  throw new Error(
    "Expected a workspace and an exact npm version in packageManager",
  );

const workspace = await mkdtemp(join(parent, "rea-npm-"));
try {
  const archive = join(workspace, `npm-${version}.tgz`);
  execFileSync(
    "npm",
    [
      "pack",
      "--ignore-scripts",
      "--loglevel=error",
      "--pack-destination",
      workspace,
      packageManager,
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  const digest = createHash("sha512")
    .update(await readFile(archive))
    .digest("base64");
  if (`sha512-${digest}` !== npmArchive.integrity)
    throw new Error(
      `npm ${version} does not match scripts/ci/npm-toolchain-integrity.json`,
    );

  execFileSync("tar", ["-xzf", archive, "-C", workspace], { stdio: "inherit" });
  const bin = join(workspace, "bin");
  await mkdir(bin);
  for (const command of ["npm", "npx"])
    await symlink(`../package/bin/${command}-cli.js`, join(bin, command));
  await rm(archive);
  process.stdout.write(`${bin}\n`);
} catch (error) {
  await rm(workspace, { recursive: true, force: true });
  throw error;
}
