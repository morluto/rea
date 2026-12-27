import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { buildAndroidVbmeta } from "../domain/firmware/androidVbmeta.fixture.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";

it("reports undefined VBMeta header flag bits as unknown coverage", async () => {
  const bytes = buildAndroidVbmeta({ header: { flags: 0x8000_0003 } });
  const directory = await createTestTempDirectory("rea-vbmeta-header-flags-");
  const path = join(directory, "vbmeta.img");
  await writeFile(path, bytes);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations.join(" ")).toContain(
    "undefined flag bits 0x80000000",
  );
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root?.format_metadata).toMatchObject({
    flag_names: ["HASHTREE_DISABLED", "VERIFICATION_DISABLED", "0x80000000"],
  });
});
