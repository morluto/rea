import { expect, it } from "vitest";

import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { readArtifactEntries } from "../../../tests/fixtures/artifactEntries.js";
import { MediaAssetArtifactReader } from "./MediaAssetArtifactReader.js";
import {
  oggPage,
  opusHeadPacket,
  opusTagsPacket,
} from "./mediaAsset.fixture.js";

it.each([
  [4, [], true],
  [4, [1], true],
  [4, [1, 1, ...Buffer.alloc(15)], true],
  [4, [1, 1, ...Buffer.alloc(16)], false],
  [16, [8, 8, ...Buffer.alloc(511)], true],
  [16, [8, 8, ...Buffer.alloc(512)], false],
] as const)(
  "checks family 3 matrix bytes for %i outputs (case %#)",
  async (channels, routing, short) => {
    const packet = opusHeadPacket(channels, 3, [...routing]);
    const segments = [
      ...Buffer.alloc(Math.floor(packet.length / 255), 255),
      packet.length % 255,
    ];
    const result = await readHead(packet, segments);
    expect(result.metadata).toMatchObject({
      vendor: "enc",
      mapping_family: 3,
      extent_check: "consistent",
    });
    expect(result.metadata).not.toHaveProperty("channel_mapping_table");
    expect(result.coverage[0]).toEqual({
      status: short ? "unknown" : "complete",
      limitations: short ? [expect.stringContaining("family 3")] : [],
    });
  },
);

it("does not borrow demixing bytes from a second packet on the identification page", async () => {
  const head = opusHeadPacket(4, 3, [1, 0]);
  const result = await readHead(Buffer.concat([head, Buffer.alloc(8)]), [
    head.length,
    8,
  ]);
  expect(result.coverage[0]?.limitations).toContainEqual(
    expect.stringContaining(
      "needs 8 demixing matrix bytes but the packet holds 0",
    ),
  );
});

const read = async (family: number, channels: number) => {
  const mapping = Buffer.alloc(channels * (family === 3 ? 2 : 1));
  const head = opusHeadPacket(channels, family, [1, 0, ...mapping]);
  return readHead(head);
};

const readHead = async (head: Buffer, segmentSizes = [head.length]) => {
  const bytes = Buffer.concat([
    oggPage(0, 0n, head, 2, { segmentSizes }),
    oggPage(1, 0n, opusTagsPacket(Buffer.from("enc")), 0),
    oggPage(2, 960n, Buffer.from([0xf8, 0xff, 0xfe]), 4),
  ]);
  const path = await createTestTempFile(
    "rea-ogg-ambisonics-",
    "asset.opus",
    bytes,
  );
  return readArtifactEntries(new MediaAssetArtifactReader(path, "ogg-opus"));
};

it.each([
  [2, 2],
  [3, 5],
  [2, 228],
] as const)(
  "reports incompatible family %i routing with %i output channels",
  async (family, channels) => {
    const result = await read(family, channels);
    expect(result.coverage[0]?.limitations).toEqual([
      expect.stringContaining(
        `family ${String(family)} declares ${String(channels)} output channels`,
      ),
    ]);
    expect(result.metadata).toMatchObject({
      channel_count: channels,
      mapping_family: family,
      vendor: "enc",
      extent_check: "consistent",
    });
    if (family === 2)
      expect(result.metadata).toMatchObject({
        channel_mapping_table: {
          output_channel_map: [...Buffer.alloc(channels)],
        },
      });
    else expect(result.metadata).not.toHaveProperty("channel_mapping_table");
  },
);

it.each([
  [2, 1],
  [2, 3],
  [2, 225],
  [2, 227],
  [3, 4],
  [3, 6],
  [255, 2],
] as const)(
  "accepts family %i with %i output channels",
  async (family, channels) => {
    const result = await read(family, channels);
    expect(result.coverage[0]).toEqual({ status: "complete", limitations: [] });
  },
);
