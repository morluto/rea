import { expect, it } from "vitest";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

const MAGIC = "-rom1fs-";

it.each([1, 2, 3, 4, 5, 6, 7])(
  "reports a romfs image that ends after %s magic bytes as truncated",
  async (availableBytes) => {
    const bytes = Buffer.from(MAGIC.slice(0, availableBytes), "latin1");
    expect(classifyArtifactBytesAtPath("rootfs.romfs", bytes)).toEqual({
      kind: "container",
      format: "romfs",
    });
    const path = await createTestTempFile(
      "rea-romfs-cut-magic-",
      "rootfs.romfs",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "romfs",
        detail: `romfs magic requires 8 bytes but only ${String(availableBytes)} are available`,
        offset: 0,
        field: "magic",
        extent: { availableBytes, requiredBytes: 8 },
      },
    });
  },
);

it("keeps a magic prefix that continues or diverges unrecognized", () => {
  expect(
    classifyArtifactBytesAtPath("notes.txt", Buffer.from("-rom notes")).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath("rootfs.romfs", Buffer.from("-rom2", "latin1"))
      .format,
  ).toBe("file");
  const continued = Buffer.alloc(16);
  continued.write(MAGIC.slice(0, 4), "latin1");
  expect(classifyArtifactBytesAtPath("rootfs.romfs", continued).format).toBe(
    "file",
  );
});

it.each([1, 2, 3, 4, 5, 6, 7])(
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
