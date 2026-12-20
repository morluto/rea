import { expect, it } from "vitest";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";

const MAGIC = Buffer.from([0x6f, 0x0d, 0x0d, 0x0a]);

it.each([4, 8, 15])(
  "reports a python-pyc header cut to %i bytes as truncated",
  async (length) => {
    const path = await createTestTempFile(
      "rea-pyc-short-header-",
      "short.pyc",
      Buffer.concat([MAGIC, Buffer.alloc(Math.max(0, length - 4))]).subarray(
        0,
        length,
      ),
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "python-pyc",
        field: "header",
        offset: 0,
        extent: { availableBytes: length, requiredBytes: 16 },
      },
    });
  },
);

it("keeps a 16-byte python-pyc header in the resource inventory", async () => {
  const path = await createTestTempFile(
    "rea-pyc-header-",
    "header.pyc",
    Buffer.concat([MAGIC, Buffer.alloc(12)]),
  );
  const result = await inventoryArtifact(path);
  expect(result.manifest.root_format).toBe("python-pyc");
});
