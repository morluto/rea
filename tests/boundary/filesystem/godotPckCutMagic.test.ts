import { expect, it } from "vitest";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

const MAGIC = Buffer.from("GDPC", "latin1");

it.each([1, 2, 3])(
  "reports a Godot pack that ends after %s magic bytes as truncated",
  async (availableBytes) => {
    const bytes = MAGIC.subarray(0, availableBytes);
    expect(classifyArtifactBytesAtPath("pack.pck", bytes).format).toBe(
      "godot-pck",
    );
    const path = await createTestTempFile(
      "rea-godot-pck-cut-magic-",
      "pack.pck",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "godot-pck",
        offset: 0,
        field: "header",
        extent: { availableBytes, requiredBytes: 84 },
      },
    });
  },
);

it("keeps a magic prefix that continues or diverges unrecognized", () => {
  expect(
    classifyArtifactBytesAtPath("notes.txt", Buffer.from("GD notes")).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath("pack.pck", Buffer.from("GDX", "latin1"))
      .format,
  ).toBe("file");
  const continued = Buffer.alloc(84);
  continued.write("GD", "latin1");
  expect(classifyArtifactBytesAtPath("pack.pck", continued).format).toBe(
    "file",
  );
});

it.each([1, 2, 3])(
  "keeps a %s-byte magic prefix of a longer file unrecognized",
  (prefixBytes) => {
    expect(
      recognizeArtifactFormat({
        prefix: MAGIC.subarray(0, prefixBytes),
        fileSize: 84,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);
