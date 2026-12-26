import { expect, it } from "vitest";

import { buildIso9660Image } from "./iso9660.fixture.js";
import {
  ISO9660_DESCRIPTOR_OFFSET,
  ISO9660_SECTOR_BYTES,
} from "./iso9660Structures.js";
import { parseIso9660VolumeDescriptors } from "./iso9660VolumeDescriptors.js";

it("rejects an El Torito catalog sector outside the volume space", () => {
  const { bytes, layout } = buildIso9660Image({ elTorito: true });
  const bootRecord = layout.primaryDescriptor + ISO9660_SECTOR_BYTES;
  const volumeBlocks = bytes.readUInt32LE(layout.primaryDescriptor + 80);
  bytes.writeUInt32LE(volumeBlocks + 1, bootRecord + 71);
  const descriptors = bytes.subarray(
    ISO9660_DESCRIPTOR_OFFSET,
    ISO9660_DESCRIPTOR_OFFSET + 8 * ISO9660_SECTOR_BYTES,
  );
  expect(
    parseIso9660VolumeDescriptors(descriptors, bytes.length),
  ).toMatchObject({
    ok: false,
    error: {
      failure: {
        kind: "malformed",
        offset: bootRecord + 71,
        field: "boot_catalog_sector",
      },
    },
  });
});
