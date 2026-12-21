import { expect, it } from "vitest";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

const MAGIC = Buffer.from("DDS ", "latin1");

it.each([1, 2, 3])(
  "reports a DDS texture that ends after %s magic bytes as truncated",
  async (availableBytes) => {
    const bytes = MAGIC.subarray(0, availableBytes);
    expect(classifyArtifactBytesAtPath("tex.dds", bytes).format).toBe("dds");
    const path = await createTestTempFile(
      "rea-dds-cut-magic-",
      "tex.dds",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "dds",
        detail: "DDS header is cut off",
        offset: 4,
        extent: { availableBytes, requiredBytes: 128 },
      },
    });
  },
);

it("keeps a magic prefix that continues or diverges unrecognized", () => {
  expect(
    classifyArtifactBytesAtPath("notes.txt", Buffer.from("DD notes")).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath("tex.dds", Buffer.from("DDX", "latin1")).format,
  ).toBe("file");
  const continued = Buffer.alloc(128);
  continued.write("DD", "latin1");
  expect(classifyArtifactBytesAtPath("tex.dds", continued).format).toBe("file");
});

it.each([1, 2, 3])(
  "keeps a %s-byte magic prefix of a longer file unrecognized",
  (prefixBytes) => {
    expect(
      recognizeArtifactFormat({
        prefix: MAGIC.subarray(0, prefixBytes),
        fileSize: 128,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);
