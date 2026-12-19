import { expect, it } from "vitest";

import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { recognizeArtifactFormat } from "../domain/artifactFormatRecognition.js";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";

const MAGIC = Buffer.from("GDPC", "latin1");

const write = (bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-godot-pck-cut-magic-", "cut.pck", bytes);

it.each([2, 3])(
  "reports a Godot PCK cut to %i magic bytes as a truncated header",
  async (length) => {
    const bytes = MAGIC.subarray(0, length);
    expect(
      recognizeArtifactFormat({
        prefix: bytes,
        fileSize: length,
        espFlashLayout: false,
      }),
    ).toMatchObject({ state: "recognized", format: "godot-pck" });
    const path = await write(bytes);
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { format: "godot-pck" },
    });
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "godot-pck",
        detail: `Godot PCK header needs 84 bytes; the file holds ${String(length)}`,
        offset: 0,
        field: "header",
        extent: { availableBytes: length, requiredBytes: 84 },
      },
    });
  },
);

it.each([1, 2, 3])(
  "keeps a %i-byte Godot PCK magic prefix of a larger file out of the format",
  (length) => {
    expect(
      recognizeArtifactFormat({
        prefix: MAGIC.subarray(0, length),
        fileSize: 64,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);

it.each([
  ["a lone first magic byte", Buffer.from("G", "latin1")],
  ["a file that leaves the magic", Buffer.from("GDX", "latin1")],
  [
    "a longer file that leaves the magic",
    Buffer.from("GDPX\0\0\0\0", "latin1"),
  ],
])("does not recognize %s as a Godot PCK", async (_, bytes) => {
  const target = await parseBinaryTarget(await write(bytes));
  expect(target.ok && target.value.format === "godot-pck").toBe(false);
});
