import { expect, it } from "vitest";

import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { readArtifactEntries } from "../../../tests/fixtures/artifactEntries.js";
import { MediaAssetArtifactReader } from "./MediaAssetArtifactReader.js";
import { bink2Fixture } from "./mediaAsset.fixture.js";

const read = async (bytes: Buffer) => {
  const path = await createTestTempFile(
    "rea-bink2-frame-header-",
    "asset.bk2",
    bytes,
  );
  return readArtifactEntries(new MediaAssetArtifactReader(path, "bink2"));
};

it.each([
  [0, 1],
  [30, 0],
  [0, 0],
] as const)(
  "reports a Bink 2 frame rate of %i/%i without dropping frame data",
  async (numerator, denominator) => {
    const bytes = bink2Fixture(2);
    bytes.writeUInt32LE(numerator, 28);
    bytes.writeUInt32LE(denominator, 32);
    const result = await read(bytes);
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations).toEqual([
      expect.stringContaining(
        `frame rate ${String(numerator)}/${String(denominator)}`,
      ),
    ]);
    expect(result.metadata).toMatchObject({
      fps_numerator: numerator,
      fps_denominator: denominator,
      extent_check: "consistent",
    });
    expect(result.contents.get("frame-offsets.bin")).toEqual(
      bytes.subarray(48, 60),
    );
    expect(result.contents.get("frames.bin")).toEqual(bytes.subarray(60));
  },
);

it.each([0, 16])(
  "compares the largest frame with the declared size with %i trailing bytes",
  async (extra) => {
    const bytes = bink2Fixture(2);
    bytes.writeUInt32LE(bytes.length + 1, 12);
    const result = await read(Buffer.concat([bytes, Buffer.alloc(extra)]));
    expect(result.metadata).toMatchObject({
      largest_frame_size: bytes.length + 1,
      extent_check: extra === 0 ? "consistent" : "trailing-bytes",
    });
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations).toContainEqual(
      expect.stringContaining("largest frame"),
    );
    if (extra > 0)
      expect(result.coverage[0]?.limitations).toContainEqual(
        expect.stringContaining("16 byte(s) follow"),
      );
    expect(result.contents.get("frames.bin")).toEqual(bytes.subarray(60));
  },
);

it("retains frame diagnostics when the audio track tables do not fit", async () => {
  const bytes = bink2Fixture(2);
  bytes.writeUInt32LE(0, 32);
  bytes.writeUInt32LE(12, 40);
  const result = await read(bytes);
  expect(result.entries).toEqual([]);
  expect(result.coverage[0]?.limitations).toEqual(
    expect.arrayContaining([
      expect.stringContaining("audio track tables end"),
      expect.stringContaining("frame rate 30/0"),
    ]),
  );
});

it("accepts fractional frame rates and frames within the declared size", async () => {
  const bytes = bink2Fixture(2);
  bytes.writeUInt32LE(30_000, 28);
  bytes.writeUInt32LE(1001, 32);
  const result = await read(bytes);
  expect(result.coverage[0]).toEqual({ status: "complete", limitations: [] });
});
