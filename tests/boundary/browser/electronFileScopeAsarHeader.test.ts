import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { authorizedElectronFile } from "../../../src/browser/ElectronFileScope.js";
import { asarHeaderBytes } from "../../fixtures/asarHeader.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("refuses ASAR member authorization when the header repeats a member name", async () => {
  const root = await createTestTempDirectory("rea-electron-as-header-");
  const archive = join(root, "app.asar");
  const member = JSON.stringify({ size: 0, offset: "0" });
  await writeFile(
    archive,
    asarHeaderBytes(
      `{"files":{"index.html":${member},"index.html":${member}}}`,
    ),
  );
  await expect(
    authorizedElectronFile(pathToFileURL(join(archive, "index.html")).href),
  ).resolves.toBeUndefined();
});
