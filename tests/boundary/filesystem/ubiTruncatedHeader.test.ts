import { expect, it } from "vitest";
import { twoVolumeUbiImage } from "../../../src/domain/firmware/ubiImage.fixture.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

it.each([4, 32, 63])(
  "reports a UBI image cut to %i bytes as truncated",
  async (availableBytes) => {
    const bytes = Buffer.from(twoVolumeUbiImage().subarray(0, availableBytes));
    const path = await createTestTempFile(
      "rea-ubi-truncated-header-",
      "short.ubi",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "ubi-image",
        offset: 0,
        field: "erase-counter",
        extent: { availableBytes, requiredBytes: 64 },
      },
    });
  },
);
