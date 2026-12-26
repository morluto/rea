import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("reports an Apple partition-map signature cut before its final byte", async () => {
  const root = await createTestTempDirectory("rea-raw-dmg-apm-cut-");
  const bytes = Buffer.alloc(513);
  bytes.write("ER", 0, "ascii");
  bytes[512] = 0x50;
  const cut = join(root, "cut.dmg");
  await writeFile(cut, bytes);
  await expect(inventoryArtifact(cut)).rejects.toMatchObject({
    reason: "truncated",
    message: expect.stringContaining(
      "Apple partition map signature requires 2 bytes",
    ),
    parseFailure: {
      kind: "truncated",
      format: "dmg",
      offset: 512,
      field: "header",
      extent: { availableBytes: 1, requiredBytes: 2 },
    },
  });
  await expect(parseBinaryTarget(cut)).resolves.toMatchObject({
    ok: false,
    error: {
      reason:
        "truncated Apple partition map signature: 1 bytes available, at least 2 required",
    },
  });
  bytes[512] = 0x51;
  const mismatch = join(root, "mismatch.dmg");
  await writeFile(mismatch, bytes);
  await expect(inventoryArtifact(mismatch)).resolves.toMatchObject({
    manifest: { root_format: "file" },
  });
  await expect(parseBinaryTarget(mismatch)).resolves.toMatchObject({
    ok: false,
  });
});
