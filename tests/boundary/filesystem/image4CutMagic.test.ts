import { expect, it } from "vitest";
import { im4p } from "../../../src/domain/apple/image4.fixture.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";

const cutMagic = im4p().subarray(0, 7);

it("recognizes an Image4 magic cut before its last byte as apple-img4", async () => {
  expect(classifyArtifactBytesAtPath("kernelcache.im4p", cutMagic)).toEqual({
    kind: "container",
    format: "apple-img4",
  });
  expect(
    classifyArtifactBytesAtPath("kernelcache.im4p", im4p().subarray(0, 4))
      .format,
  ).toBe("file");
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
      extent: { availableBytes: 3, requiredBytes: 4 },
    },
  });
});
