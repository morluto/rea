import { expect, it } from "vitest";

import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { readArtifactEntries } from "../../../tests/fixtures/artifactEntries.js";
import { MediaAssetArtifactReader } from "./MediaAssetArtifactReader.js";
import {
  oggPage,
  opusHeadPacket,
  opusTagsPacket,
} from "./mediaAsset.fixture.js";

const read = async (family: number, channels: number) => {
  const mapping = Buffer.alloc(channels * (family === 3 ? 2 : 1));
  const head = opusHeadPacket(channels, family, [1, 0, ...mapping]);
  const bytes = Buffer.concat([
    oggPage(0, 0n, head, 2),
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
