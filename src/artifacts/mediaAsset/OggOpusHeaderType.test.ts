import { expect, it } from "vitest";

import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { readArtifactEntries } from "../../../tests/fixtures/artifactEntries.js";
import { MediaAssetArtifactReader } from "./MediaAssetArtifactReader.js";
import {
  oggPage,
  opusHeadPacket,
  opusTagsPacket,
} from "./mediaAsset.fixture.js";

const read = async (bytes: Buffer) =>
  readArtifactEntries(
    new MediaAssetArtifactReader(
      await createTestTempFile("rea-ogg-header-type-", "asset.opus", bytes),
      "ogg-opus",
    ),
  );

const opusStream = (headFlags: number, tagsFlags = 0): Buffer =>
  Buffer.concat([
    oggPage(0, 0n, opusHeadPacket(), headFlags),
    oggPage(1, 0n, opusTagsPacket(Buffer.from("enc")), tagsFlags),
    oggPage(2, 960n, Buffer.from([1]), 4),
  ]);

it("keeps a clean Opus stream complete with no header_type limitation", async () => {
  const result = await read(opusStream(2));
  expect(result.coverage[0]).toEqual({ status: "complete", limitations: [] });
  expect(result.metadata).toMatchObject({
    vendor: "enc",
    extent_check: "consistent",
  });
});

it.each([
  ["OpusHead", 2 | 0x80, 0],
  ["OpusTags", 2, 0x80],
] as const)(
  "reports reserved Ogg header_type bits on the %s page as unknown coverage",
  async (_page, headFlags, tagsFlags) => {
    const result = await read(opusStream(headFlags, tagsFlags));
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(
      result.coverage[0]?.limitations.some((line) =>
        line.includes("reserved header_type bits 0x80"),
      ),
    ).toBe(true);
    expect(result.metadata).toMatchObject({
      channel_count: 2,
      extent_check: "trailing-bytes",
    });
  },
);
