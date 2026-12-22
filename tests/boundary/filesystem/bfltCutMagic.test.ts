import { expect, it } from "vitest";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

it.each([1, 2, 3])(
  "reports a bFLT executable that ends after %s magic bytes as truncated",
  async (availableBytes) => {
    const bytes = Buffer.from("bFLT".slice(0, availableBytes), "latin1");
    expect(classifyArtifactBytesAtPath("app.flt", bytes)).toEqual({
      kind: "container",
      format: "bflt",
    });
    const path = await createTestTempFile(
      "rea-bflt-cut-magic-",
      "app.flt",
      bytes,
    );
    const failure: unknown = await inventoryArtifact(path).catch(
      (cause: unknown) => cause,
    );
    expect(failure).toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "bflt",
        detail: `bFLT is truncated: bFLT header needs 64 bytes; the file has ${String(availableBytes)}`,
        extent: { availableBytes, requiredBytes: 64 },
      },
    });
    expect(failure).not.toHaveProperty("parseFailure.offset");
    expect(failure).not.toHaveProperty("parseFailure.field");
  },
);

it("keeps a magic prefix that continues or diverges unrecognized", () => {
  expect(
    classifyArtifactBytesAtPath("notes.txt", Buffer.from("bFL notes")).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath("app.flt", Buffer.from("bFX", "latin1")).format,
  ).toBe("file");
  const continued = Buffer.alloc(64);
  continued.write("bF", "latin1");
  expect(classifyArtifactBytesAtPath("app.flt", continued).format).toBe("file");
});

it.each([1, 2, 3])(
  "keeps a %s-byte magic prefix of a longer file unrecognized",
  (prefixBytes) => {
    expect(
      recognizeArtifactFormat({
        prefix: Buffer.from("bFLT".slice(0, prefixBytes), "latin1"),
        fileSize: 64,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);
