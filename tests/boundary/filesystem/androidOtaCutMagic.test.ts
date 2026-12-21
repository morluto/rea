import { expect, it } from "vitest";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

it.each([1, 2, 3])(
  "reports an OTA payload that ends after %s magic bytes as truncated",
  async (availableBytes) => {
    const bytes = Buffer.from("CrAU".slice(0, availableBytes), "latin1");
    expect(classifyArtifactBytesAtPath("payload.bin", bytes)).toEqual({
      kind: "container",
      format: "android-ota-payload",
    });
    const path = await createTestTempFile(
      "rea-ota-cut-magic-",
      "payload.bin",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "android-ota-payload",
        detail: `Android OTA payload header is truncated: ${String(availableBytes)} bytes, expected 24`,
        offset: 0,
        field: "header",
        extent: { availableBytes, requiredBytes: 24 },
      },
    });
  },
);

it("keeps a magic prefix that continues or diverges unrecognized", () => {
  expect(
    classifyArtifactBytesAtPath("notes.txt", Buffer.from("CrA notes")).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath("payload.bin", Buffer.from("CrX", "latin1"))
      .format,
  ).toBe("file");
  const continued = Buffer.alloc(24);
  continued.write("Cr", "latin1");
  expect(classifyArtifactBytesAtPath("payload.bin", continued).format).toBe(
    "file",
  );
});

it.each([1, 2, 3])(
  "keeps a %s-byte magic prefix of a longer file unrecognized",
  (prefixBytes) => {
    expect(
      recognizeArtifactFormat({
        prefix: Buffer.from("CrAU".slice(0, prefixBytes), "latin1"),
        fileSize: 64,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);
