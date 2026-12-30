import { expect, it } from "vitest";
import { im4p } from "../../../src/domain/apple/image4.fixture.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";

it.each([1, 2, 3])(
  "recognizes Image4 with %s observed magic bytes at EOF",
  async (availableBytes) => {
    const cutMagic = im4p().subarray(0, 4 + availableBytes);
    expect(classifyArtifactBytesAtPath("kernelcache.im4p", cutMagic)).toEqual({
      kind: "container",
      format: "apple-img4",
    });
    const path = await createTestTempFile(
      "rea-image4-cut-magic-",
      "kernelcache.im4p",
      cutMagic,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "apple-img4",
        offset: 4,
        field: "magic",
        extent: { availableBytes, requiredBytes: 4 },
      },
    });
  },
);

it("requires matching magic bytes at the physical end of the file", () => {
  const bytes = im4p();
  const mismatch = Buffer.from(bytes.subarray(0, 7));
  mismatch[6] = 0;
  expect(
    classifyArtifactBytesAtPath("kernelcache.im4p", bytes.subarray(0, 4))
      .format,
  ).toBe("file");
  expect(classifyArtifactBytesAtPath("kernelcache.im4p", mismatch).format).toBe(
    "file",
  );
  expect(
    classifyArtifactBytesAtPath(
      "kernelcache.im4p",
      bytes.subarray(0, 7),
      bytes.length,
    ).format,
  ).toBe("file");
});
