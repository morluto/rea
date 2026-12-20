import { expect, it } from "vitest";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";

it.each([2, 3, 4, 5, 6, 7])(
  "reports a binary plist header cut to %i bytes as truncated",
  async (length) => {
    const path = await createTestTempFile(
      "rea-plist-cut-header-",
      "cut.plist",
      Buffer.from("bplist00", "latin1").subarray(0, length),
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "plist",
        detail: `Binary plist header needs 8 bytes; the file holds ${String(length)}`,
        field: "header",
        offset: 0,
        extent: { availableBytes: length, requiredBytes: 8 },
      },
    });
  },
);

it("keeps complete binary and XML plists in the resource inventory", async () => {
  for (const [name, bytes] of [
    ["complete.plist", Buffer.from("bplist00", "latin1")],
    [
      "document.plist",
      Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict/></plist>\n',
        "utf8",
      ),
    ],
  ] as const) {
    const path = await createTestTempFile("rea-plist-complete-", name, bytes);
    const result = await inventoryArtifact(path);
    expect(result.manifest.root_format).toBe("plist");
    expect(result.coverage).toEqual({ scope: "root", status: "complete" });
  }
});
