import { expect, it } from "vitest";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

it.each([1, 2, 3])(
  "reports a vbmeta image that ends after %s magic bytes as truncated",
  async (availableBytes) => {
    const bytes = Buffer.from("AVB0".slice(0, availableBytes), "latin1");
    expect(classifyArtifactBytesAtPath("vbmeta.img", bytes)).toEqual({
      kind: "container",
      format: "android-vbmeta",
    });
    const path = await createTestTempFile(
      "rea-vbmeta-cut-magic-",
      "vbmeta.img",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "android-vbmeta",
        detail: `header is truncated: ${String(availableBytes)} bytes available, 256 required`,
        offset: 0,
        field: "header",
        extent: { availableBytes, requiredBytes: 256 },
      },
    });
  },
);

it("keeps a magic prefix that continues or diverges unrecognized", () => {
  expect(
    classifyArtifactBytesAtPath("notes.txt", Buffer.from("AVB notes")).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath("vbmeta.img", Buffer.from("AVX", "latin1"))
      .format,
  ).toBe("file");
  const continued = Buffer.alloc(256);
  continued.write("AV", "latin1");
  expect(classifyArtifactBytesAtPath("vbmeta.img", continued).format).toBe(
    "file",
  );
});

it.each([1, 2, 3])(
  "keeps a %s-byte magic prefix of a longer file unrecognized",
  (prefixBytes) => {
    expect(
      recognizeArtifactFormat({
        prefix: Buffer.from("AVB0".slice(0, prefixBytes), "latin1"),
        fileSize: 64,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);
