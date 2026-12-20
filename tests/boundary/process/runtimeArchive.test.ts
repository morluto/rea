import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.each(["failure", "cleanup", "cancel"])(
  "preserves runtime during %s",
  async (scenario) => {
    const root = await createTestTempDirectory("rea-runtime-archive-");
    const archive = join(root, "runtime.tar.xz");
    const hook = join(root, "pack-fixture.cjs");
    await writeFile(archive, "previous");
    await writeFile(
      hook,
      `const fs = require("node:fs");
const path = require("node:path");
const promises = require("node:fs/promises");
const remove = promises.rm;
promises.rm = async (target, options) => {
  if ("${scenario}" === "cleanup" && path.basename(target).startsWith(".rea-pack-")) throw new Error("cleanup denied");
  return remove(target, options);
};
require("node:child_process").spawnSync = (command, args, { cwd }) => {
  if (args.includes("--pack-destination")) {
    fs.writeFileSync(path.join(args.at(-1), "fixture.tgz"), "");
  } else if (args[0] === "-xzf") {
    fs.mkdirSync(path.join(cwd, "package"));
  } else if (args[0] === "-cJf") {
    fs.writeFileSync(args[1], "partial");
    if ("${scenario}" === "cancel") process.kill(process.pid, "SIGKILL");
    return { status: 42 };
  }
  return { status: 0 };
};
require("node:module").syncBuiltinESMExports();
`,
    );
    const script = resolve("scripts/pack-build-computer-runtime.mjs");
    if (scenario === "cancel") {
      const workspace = join(root, "workspace");
      await mkdir(workspace);
      const partial = join(root, "partial.tar.xz");
      const child = spawnSync(
        process.execPath,
        ["-r", hook, script, partial, "--owned-partial"],
        {
          env: {
            ...process.env,
            TMPDIR: workspace,
            TMP: workspace,
            TEMP: workspace,
          },
        },
      );
      expect(child.status).not.toBe(0);
      expect(await readFile(partial, "utf8")).toBe("partial");
      await rm(partial);
      await rm(workspace, { recursive: true });
      expect(await readFile(archive, "utf8")).toBe("previous");
      expect(await readdir(root)).toHaveLength(2);
      return;
    }
    const result = spawnSync(process.execPath, ["-r", hook, script, archive], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("failed with status 42");
    expect(await readFile(archive, "utf8")).toBe("previous");
    if (scenario === "cleanup") {
      const retained = (await readdir(root)).find((name) =>
        name.startsWith(".rea-pack-"),
      );
      expect(retained).toBeDefined();
      expect(result.stderr).toContain(join(root, retained ?? ""));
      expect(result.stderr).toContain("cleanup denied");
    } else expect(await readdir(root)).toHaveLength(2);
  },
);
