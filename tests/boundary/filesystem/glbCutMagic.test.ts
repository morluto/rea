import { expect, it } from "vitest";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

const MAGIC = Buffer.from("glTF", "latin1");

it.each([1, 2, 3])(
  "reports a GLB that ends after %s magic bytes as truncated",
  async (availableBytes) => {
    const bytes = MAGIC.subarray(0, availableBytes);
    expect(classifyArtifactBytesAtPath("model.glb", bytes).format).toBe("glb");
    const path = await createTestTempFile(
      "rea-glb-cut-magic-",
      "model.glb",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "glb",
        detail: "GLB header is cut off",
        offset: 0,
        extent: { availableBytes, requiredBytes: 12 },
      },
    });
  },
);

it("keeps a magic prefix that continues or diverges unrecognized", () => {
  expect(
    classifyArtifactBytesAtPath("notes.txt", Buffer.from("gl notes")).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath("model.glb", Buffer.from("glX", "latin1"))
      .format,
  ).toBe("file");
  const continued = Buffer.alloc(64);
  continued.write("gl", "latin1");
  expect(classifyArtifactBytesAtPath("model.glb", continued).format).toBe(
    "file",
  );
});

it.each([1, 2, 3])(
  "keeps a %s-byte magic prefix of a longer file unrecognized",
  (prefixBytes) => {
    expect(
      recognizeArtifactFormat({
        prefix: MAGIC.subarray(0, prefixBytes),
        fileSize: 64,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);
