import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { installedFridaBindingVersion } from "./fridaBindingVersion.js";

it("reads the installed binding version and keeps an unreadable one unknown", async () => {
  const root = await createTestTempDirectory("rea-frida-version-");
  const base = pathToFileURL(join(root, "entry.js"));
  expect(await installedFridaBindingVersion(base)).toBeNull();

  const installed = join(root, "node_modules", "frida");
  await mkdir(installed, { recursive: true });
  const manifest = join(installed, "package.json");
  await writeFile(
    manifest,
    JSON.stringify({ name: "frida", version: "1.2.3" }),
  );
  expect(await installedFridaBindingVersion(base)).toBe("1.2.3");

  await writeFile(manifest, JSON.stringify({ name: "frida", version: 1 }));
  expect(await installedFridaBindingVersion(base)).toBeNull();
});
