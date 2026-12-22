import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { prepareWindowsNativeInspectionWorkspace } from "../../../scripts/lib/windows-native-inspection-workspace.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { processTest } from "../../support/process/processFixture.js";

const repository = fileURLToPath(new URL("../../..", import.meta.url));

const addon = "inert inspection fixture";

async function inspectionFixture() {
  const scratch = await createTestTempDirectory(
    "rea-native-inspection-layout-",
  );
  const workspace = join(scratch, "runtime");
  const artifact = join(scratch, "injected");
  await mkdir(workspace);
  await mkdir(artifact);
  await writeFile(join(artifact, "rea-windows-x64.node"), addon);
  await writeFile(join(artifact, "manifest.json"), "{}");
  return { scratch, workspace, artifact };
}

it("copies the selected build and links its own dependencies for an alternate root", async () => {
  const { scratch, workspace, artifact } = await inspectionFixture();
  const root = join(scratch, "alternate");
  await mkdir(join(root, "dist/windows"), { recursive: true });
  await mkdir(join(root, "node_modules"));
  const source = join(root, "dist/windows/WindowsNativeLoader.js");
  await writeFile(source, "alternate loader");
  const loader = new URL(
    await prepareWindowsNativeInspectionWorkspace({
      root,
      artifact,
      workspace,
    }),
  );
  expect(await readFile(loader, "utf8")).toBe("alternate loader");
  expect(await realpath(join(workspace, "node_modules"))).toBe(
    await realpath(join(root, "node_modules")),
  );
  await writeFile(loader, "changed isolated loader");
  expect(await readFile(source, "utf8")).toBe("alternate loader");
});

processTest(
  "imports the isolated compiled Windows loader with its dependencies while keeping the injected addon separate",
  async ({ processes }) => {
    const { workspace, artifact } = await inspectionFixture();
    const loader = await prepareWindowsNativeInspectionWorkspace({
      root: repository,
      artifact,
      workspace,
    });
    const imported = await processes.run(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        [
          'import assert from "node:assert/strict";',
          "const loader = await import(" + JSON.stringify(loader) + ");",
          'assert.equal(typeof loader.systemWindowsNativeAuthority, "function");',
        ].join("\n"),
      ],
      { cwd: workspace },
    );
    expect(imported.exitCode, imported.stderr).toBe(0);
    expect(await realpath(join(workspace, "node_modules"))).toBe(
      await realpath(join(repository, "node_modules")),
    );
    const isolatedAddon = join(
      workspace,
      "native/windows/build/rea-windows-x64.node",
    );
    expect(await readFile(isolatedAddon, "utf8")).toBe(addon);
    await writeFile(isolatedAddon, "changed isolated fixture");
    expect(await readFile(join(artifact, "rea-windows-x64.node"), "utf8")).toBe(
      addon,
    );
  },
);
