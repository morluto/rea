import { expect, it } from "vitest";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

const MAGIC = Buffer.from("UnityFS\0", "latin1");

it.each([1, 2, 3, 4, 5, 6, 7])(
  "reports a UnityFS bundle that ends after %s signature bytes as truncated",
  async (availableBytes) => {
    const bytes = MAGIC.subarray(0, availableBytes);
    expect(classifyArtifactBytesAtPath("bundle.bin", bytes).format).toBe(
      "unityfs",
    );
    const path = await createTestTempFile(
      "rea-unityfs-cut-magic-",
      "bundle.bin",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "unityfs",
        offset: 0,
        field: "header",
        extent: { availableBytes, requiredBytes: 8 },
      },
    });
  },
);

it("keeps a signature prefix that continues or diverges unrecognized", () => {
  expect(
    classifyArtifactBytesAtPath("notes.txt", Buffer.from("Unity notes")).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath("bundle.bin", Buffer.from("UnityFX", "latin1"))
      .format,
  ).toBe("file");
  const continued = Buffer.alloc(16);
  continued.write("UnityF", "latin1");
  expect(classifyArtifactBytesAtPath("bundle.bin", continued).format).toBe(
    "file",
  );
});

it.each([1, 2, 3, 4, 5, 6])(
  "keeps a %s-byte signature prefix of a longer file unrecognized",
  (prefixBytes) => {
    expect(
      recognizeArtifactFormat({
        prefix: MAGIC.subarray(0, prefixBytes),
        fileSize: 16,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);
