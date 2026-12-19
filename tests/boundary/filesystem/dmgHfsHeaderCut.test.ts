import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const hfsImage = (size: number, signature: string): Buffer => {
  const bytes = Buffer.alloc(size);
  bytes.write(signature, 1024, "ascii");
  return bytes;
};

it("reports HFS+ and HFSX volume headers cut before their version as truncated", async () => {
  const root = await createTestTempDirectory("rea-raw-dmg-hfs-cut-");
  for (const [name, signature, size, available] of [
    ["hfs.dmg", "H+", 1026, 2],
    ["hfsx.dmg", "HX", 1027, 3],
  ] as const) {
    const path = join(root, name);
    await writeFile(path, hfsImage(size, signature));
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      message: expect.stringContaining("HFS+ volume header requires 4 bytes"),
      parseFailure: {
        kind: "truncated",
        format: "dmg",
        offset: 1024,
        field: "header",
        extent: { availableBytes: available, requiredBytes: 4 },
      },
    });
    await expect(parseBinaryTarget(path)).resolves.toMatchObject({
      ok: false,
      error: {
        reason: `truncated HFS+ volume header: ${available} bytes available, at least 4 required`,
      },
    });
  }
  const mismatch = join(root, "mismatch.dmg");
  await writeFile(mismatch, hfsImage(1026, "H,"));
  await expect(inventoryArtifact(mismatch)).resolves.toMatchObject({
    manifest: { root_format: "file" },
  });
  await expect(parseBinaryTarget(mismatch)).resolves.toMatchObject({
    ok: false,
  });
});
