import { expect, it } from "vitest";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

const MAGIC = Buffer.from([0xca, 0xfe, 0xba, 0xbe]);
const HEADER_BYTES = 8;

it.each([1, 2, 3])(
  "reports a JVM class cut after %s CAFEBABE bytes as truncated",
  async (availableBytes) => {
    const bytes = MAGIC.subarray(0, availableBytes);
    const path = await createTestTempFile(
      `rea-jvm-class-cut-magic-${String(availableBytes)}-`,
      "input",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "jvm-class",
        detail: `JVM class header requires ${String(HEADER_BYTES)} bytes; the file is ${String(availableBytes)} bytes.`,
        offset: 0,
        field: "header",
        extent: { availableBytes, requiredBytes: HEADER_BYTES },
      },
    });
  },
);

it("keeps divergent or continued class magic prefixes out of the truncated claim", async () => {
  for (const [name, bytes] of [
    ["diverged", Buffer.from([0xca, 0xfe, 0xbb])],
    ["continued", Buffer.concat([MAGIC.subarray(0, 3), Buffer.alloc(61)])],
  ] as const) {
    const path = await createTestTempFile(
      `rea-jvm-class-cut-magic-${name}-`,
      "input",
      bytes,
    );
    const snapshot = await inventoryArtifact(path);
    expect(snapshot.manifest.root_format).toBe("file");
  }
});
