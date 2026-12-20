import { spawnSync } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("keeps the previous runtime archive when tar fails mid-write", async () => {
  const root = await createTestTempDirectory("rea-runtime-archive-");
  const archive = join(root, "runtime.tar.xz");
  const hook = join(root, "pack-fixture.cjs");
  await writeFile(archive, "previous");
  await writeFile(
    hook,
    `const fs = require("node:fs");
const path = require("node:path");
require("node:child_process").spawnSync = (command, args, { cwd }) => {
  if (args.includes("--pack-destination")) {
    fs.writeFileSync(path.join(args.at(-1), "fixture.tgz"), "");
  } else if (args[0] === "-xzf") {
    fs.mkdirSync(path.join(cwd, "package"));
  } else if (args[0] === "-cJf") {
    fs.writeFileSync(args[1], "partial");
    return { status: 42 };
  }
  return { status: 0 };
};
require("node:module").syncBuiltinESMExports();
`,
  );
  const script = resolve("scripts/pack-build-computer-runtime.mjs");
  const result = spawnSync(process.execPath, ["-r", hook, script, archive], {
    encoding: "utf8",
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("failed with status 42");
  expect(await readFile(archive, "utf8")).toBe("previous");
  expect(await readdir(root)).toHaveLength(2);
});
