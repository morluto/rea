import { expect, it } from "vitest";

import { buildIso9660Image } from "./iso9660.fixture.js";
import {
  ISO9660_DESCRIPTOR_OFFSET,
  ISO9660_SECTOR_BYTES,
} from "./iso9660Structures.js";
import { parseIso9660VolumeDescriptors } from "./iso9660VolumeDescriptors.js";

const descriptors = (image: Buffer) =>
  parseIso9660VolumeDescriptors(
    image.subarray(
      ISO9660_DESCRIPTOR_OFFSET,
      ISO9660_DESCRIPTOR_OFFSET + 8 * ISO9660_SECTOR_BYTES,
    ),
    image.length,
  );

it("reports nonzero reserved bytes in primary and Joliet volume descriptors", () => {
  const primaryImage = buildIso9660Image({});
  const clean = descriptors(primaryImage.bytes);
  expect(clean.ok && clean.value).toMatchObject({
    treeCoverage: "complete",
    limitations: [],
  });
  const primary = Buffer.from(primaryImage.bytes);
  primary[primaryImage.layout.primaryDescriptor + 882] = 1;
  primary[primaryImage.layout.primaryDescriptor + 1395] = 2;
  const changed = descriptors(primary);
  expect(changed.ok && changed.value).toMatchObject({
    treeCoverage: "unknown",
    limitations: [
      `2 nonzero byte(s) in the ISO 9660 primary volume descriptor reserved fields, the first at offset ${String(primaryImage.layout.primaryDescriptor + 882)}, were not interpreted.`,
    ],
  });
  const jolietImage = buildIso9660Image({ joliet: true });
  const joliet = Buffer.from(jolietImage.bytes);
  const at = jolietImage.layout.primaryDescriptor + ISO9660_SECTOR_BYTES;
  joliet[at + 1395] = 2;
  const admitted = descriptors(joliet);
  expect(admitted.ok && admitted.value.limitations).toContain(
    `1 nonzero byte(s) in the ISO 9660 Joliet supplementary volume descriptor reserved fields, the first at offset ${String(at + 1395)}, were not interpreted.`,
  );
});
