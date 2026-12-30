import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { removePackageSubdirectories } from "../../../scripts/lib/package-workspace-cleanup.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("leaves one directory and loose files for fixture release", async () => {
  const root = await createTestTempDirectory("rea-package-cleanup-");
  await mkdir(join(root, "prefix"));
  await writeFile(join(root, "report"), "complete");
  await removePackageSubdirectories(root);
  expect((await readdir(root)).sort()).toEqual(["prefix", "report"]);
});

it.skipIf(process.platform === "win32")(
  "finishes both package directory batches and leaves links and the root to the fixture",
  async () => {
    const parent = await createTestTempDirectory("rea-package-cleanup-");
    const root = join(parent, "workspace");
    const sibling = join(parent, "retained");
    await mkdir(root);
    await mkdir(sibling);
    await writeFile(join(sibling, "manifest"), "retained");
    await symlink(sibling, join(root, "external"));
    await writeFile(join(root, "report"), "complete");
    for (const name of ["prefix", "prefix-no-optional", "repository"]) {
      const path = join(root, name);
      await mkdir(path);
      await symlink(sibling, join(path, "link"));
      await writeFile(join(path, "payload"), name);
    }
    await removePackageSubdirectories(root);
    expect((await readdir(root)).sort()).toEqual(["external", "report"]);
    expect(await readFile(join(sibling, "manifest"), "utf8")).toBe("retained");
  },
);
