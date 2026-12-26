import { expect, it } from "vitest";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { parsePrefetchHeader } from "../../../src/domain/windows/prefetchFormat.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

const prefetchPrefix = (length: number): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32LE(23);
  bytes.write("SCCA", 4, "ascii");
  return bytes.subarray(0, length);
};

it.each([5, 6, 7])(
  "claims a %i-byte Prefetch capture and reports its truncated signature",
  async (length) => {
    const bytes = prefetchPrefix(length);
    const extent = { availableBytes: length - 4, requiredBytes: 4 };
    expect(classifyArtifactBytesAtPath("program.pf", bytes)).toEqual({
      kind: "container",
      format: "windows-prefetch",
    });
    expect(
      recognizeArtifactFormat({
        prefix: bytes,
        fileSize: bytes.length,
        espFlashLayout: false,
      }),
    ).toMatchObject({ state: "recognized", format: "windows-prefetch" });
    const path = await createTestTempFile(
      "rea-prefetch-cut-",
      "program.pf",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "windows-prefetch",
        field: "signature",
        offset: 4,
        extent,
      },
    });
  },
);

it("needs at least one signature byte to identify an unknown file", () => {
  const bytes = prefetchPrefix(4);
  expect(classifyArtifactBytesAtPath("scalar.bin", bytes).format).toBe("file");
  expect(parsePrefetchHeader(bytes, bytes.length)).toMatchObject({
    ok: false,
    error: {
      failure: {
        kind: "truncated",
        field: "signature",
        offset: 4,
        extent: { availableBytes: 0, requiredBytes: 4 },
      },
    },
  });
});

it("leaves diverging signature bytes and short prefixes of longer files unclaimed", () => {
  const diverging = Buffer.from(prefetchPrefix(7));
  diverging[6] = 0x58;
  expect(classifyArtifactBytesAtPath("program.pf", diverging).format).toBe(
    "file",
  );
  expect(
    recognizeArtifactFormat({
      prefix: prefetchPrefix(5),
      fileSize: 512,
      espFlashLayout: false,
    }),
  ).toBeUndefined();
});
