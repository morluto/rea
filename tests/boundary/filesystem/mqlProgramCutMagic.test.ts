import { expect, it } from "vitest";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

const MAGIC = "EX-";
const HEADER_BYTES = 0x2e8;

it.each([1, 2])(
  "reports an MQL program that ends after %s magic bytes as truncated",
  async (availableBytes) => {
    const bytes = Buffer.from(MAGIC.slice(0, availableBytes), "latin1");
    expect(classifyArtifactBytesAtPath("program.ex4", bytes).format).toBe(
      "mql-program",
    );
    const path = await createTestTempFile(
      "rea-mql-cut-magic-",
      "program.ex4",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "mql-program",
        detail: `EX4 or EX5 header needs ${String(HEADER_BYTES)} bytes; the file has ${String(availableBytes)}.`,
        offset: 0,
        field: "header",
        extent: {
          availableBytes,
          requiredBytes: HEADER_BYTES,
        },
      },
    });
  },
);

it("keeps a magic prefix that continues or diverges unrecognized", () => {
  expect(
    classifyArtifactBytesAtPath("notes.txt", Buffer.from("EX notes")).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath("program.ex4", Buffer.from("EZ", "latin1"))
      .format,
  ).toBe("file");
  const continued = Buffer.alloc(HEADER_BYTES);
  continued.write("EX", "latin1");
  expect(classifyArtifactBytesAtPath("program.ex4", continued).format).toBe(
    "file",
  );
});

it.each([1, 2])(
  "keeps a %s-byte magic prefix of a longer file unrecognized",
  (prefixBytes) => {
    expect(
      recognizeArtifactFormat({
        prefix: Buffer.from(MAGIC.slice(0, prefixBytes), "latin1"),
        fileSize: 64,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);
