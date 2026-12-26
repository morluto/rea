import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { hasDiskImageSignature } from "../../../src/domain/apple/diskImageFormat.js";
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
        _tag: "BinaryTargetError",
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

it("keeps a contradictory HFS+ version outside the truncated-header classification", async () => {
  const root = await createTestTempDirectory("rea-raw-dmg-hfs-version-");
  const path = join(root, "mismatch-version.dmg");
  const bytes = hfsImage(1027, "H+");
  bytes[1026] = 1;
  await writeFile(path, bytes);
  await expect(inventoryArtifact(path)).resolves.toMatchObject({
    manifest: { root_format: "file" },
  });
  await expect(parseBinaryTarget(path)).resolves.toMatchObject({
    ok: false,
    error: {
      reason: expect.not.stringContaining("truncated HFS+ volume header"),
    },
  });
});

it.each([
  ["H+", 4, 5],
  ["HX", 5, 4],
] as const)(
  "recognizes a complete %s prefix with its matching version",
  async (signature, version, otherVersion) => {
    const bytes = hfsImage(1028, signature);
    const read = async (offset: number, length: number) =>
      bytes.subarray(offset, offset + length);
    bytes.writeUInt16BE(version, 1026);
    await expect(hasDiskImageSignature(bytes.length, read)).resolves.toBe(true);
    bytes.writeUInt16BE(otherVersion, 1026);
    await expect(hasDiskImageSignature(bytes.length, read)).resolves.toBe(
      false,
    );
  },
);
