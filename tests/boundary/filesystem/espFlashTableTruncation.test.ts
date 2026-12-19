import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ArtifactProvider } from "../../../src/artifacts/ArtifactProvider.js";
import { espFlashDump } from "../../../src/domain/firmware/espFlash.fixture.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("reports an ESP flash partition table cut inside its first entry as truncated", async () => {
  const root = await createTestTempDirectory("rea-esp-flash-short-table-");
  const path = join(root, "flash.bin");
  await writeFile(path, espFlashDump({}).subarray(0, 0x8000 + 10));
  const session = createTestBinarySession(new ArtifactProvider({}));
  expect((await session.open(path)).ok).toBe(true);
  expect(await session.execute("inspect_artifact", {})).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisTargetFailureError",
      failure: {
        kind: "truncated",
        format: "esp-flash-image",
        field: "partition_table",
        extent: { availableBytes: 10, requiredBytes: 32 },
      },
    },
  });
});
