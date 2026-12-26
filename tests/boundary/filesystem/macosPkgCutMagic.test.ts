import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";

it.each(["x", "xa", "xar"])(
  "reports a macOS package XAR magic cut to %s as truncated",
  async (prefix) => {
    const root = await createTestTempDirectory("rea-pkg-cut-magic-");
    const path = join(root, "fixture.pkg");
    const bytes = Buffer.from(prefix, "latin1");
    await writeFile(path, bytes);
    const inventory = await inventoryArtifact(path);
    expect(inventory.manifest).toMatchObject({
      root_format: "pkg",
      node_count: 1,
      occurrence_count: 1,
      edge_count: 0,
    });
    expect(inventory.occurrences[0]?.format_metadata).toHaveProperty(
      "xar.magic",
      prefix,
    );
    expect(inventory.occurrences[0]?.format_metadata).toMatchObject({
      kind: "macos-pkg",
      refusals: [
        expect.objectContaining({
          code: "truncated-header",
          message: `XAR header is truncated: ${String(bytes.length)} bytes, expected 28`,
        }),
      ],
    });
  },
);

it("leaves mismatched and continuing short XAR leads unclassified", async () => {
  for (const bytes of [
    Buffer.from("xay", "latin1"),
    Buffer.from("nar", "latin1"),
    Buffer.from("xarx", "latin1"),
  ]) {
    const root = await createTestTempDirectory("rea-pkg-cut-magic-negative-");
    const path = join(root, "fixture.pkg");
    await writeFile(path, bytes);
    const inventory = await inventoryArtifact(path);
    expect(inventory.manifest.root_format).not.toBe("pkg");
  }
});
