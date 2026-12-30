import { expect, it } from "vitest";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

const SIGNATURE = "LPKSHHRH";

it.each([1, 2, 3, 4, 5, 6, 7])(
  "reports a journal that ends after %s signature bytes as truncated",
  async (availableBytes) => {
    const bytes = Buffer.from(SIGNATURE.slice(0, availableBytes), "latin1");
    expect(classifyArtifactBytesAtPath("system.journal", bytes)).toEqual({
      kind: "resource",
      format: "systemd-journal",
    });
    const path = await createTestTempFile(
      "rea-systemd-journal-cut-",
      "system.journal",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "systemd-journal",
        detail: `journal ends inside its 8-byte "LPKSHHRH" signature after ${String(availableBytes)} bytes`,
        offset: 0,
        field: "header",
        extent: { availableBytes, requiredBytes: 8 },
      },
    });
  },
);

it("keeps a signature prefix that continues or diverges unrecognized", () => {
  const signature = Buffer.from(SIGNATURE, "latin1");
  expect(
    classifyArtifactBytesAtPath("notes.txt", Buffer.from("LPKS notes")).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath("system.journal", Buffer.from("LPKX", "latin1"))
      .format,
  ).toBe("file");
  const continued = Buffer.alloc(208);
  signature.copy(continued, 0, 0, 4);
  expect(classifyArtifactBytesAtPath("system.journal", continued).format).toBe(
    "file",
  );
});

it.each([1, 2, 3, 4, 5, 6, 7])(
  "keeps a %s-byte signature prefix of a longer file unrecognized",
  (prefixBytes) => {
    expect(
      recognizeArtifactFormat({
        prefix: Buffer.from(SIGNATURE.slice(0, prefixBytes), "latin1"),
        fileSize: 64,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);
