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

it("reports a zero Bink 2 frame count while keeping the offset table", async () => {
  const bytes = bink2Fixture(0);
  bytes.writeUInt32LE(0, 12);
  const result = await read(bytes);
  expect(result.coverage[0]).toEqual({
    status: "unknown",
    limitations: [expect.stringContaining("zero frames")],
  });
  expect(result.metadata).toMatchObject({
    frame_count: 0,
    largest_frame_size: 0,
    extent_check: "consistent",
  });
  expect(result.contents.get("frame-offsets.bin")).toEqual(
    bytes.subarray(48, 52),
  );
  expect(result.contents.has("frames.bin")).toBe(false);
});

it.each([
  [0, 720],
  [1280, 0],
] as const)(
  "reports Bink 2 dimensions of %i by %i without dropping frame bytes",
  async (width, height) => {
    const bytes = bink2Fixture(2);
    bytes.writeUInt32LE(width, 20);
    bytes.writeUInt32LE(height, 24);
    const result = await read(bytes);
    expect(result.coverage[0]).toEqual({
      status: "unknown",
      limitations: [expect.stringContaining("dimensions")],
    });
    expect(result.metadata).toMatchObject({
      width,
      height,
      extent_check: "consistent",
    });
    expect(result.contents.get("frames.bin")).toEqual(bytes.subarray(60));
  },
);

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

it.each([0, 16])(
  "excludes the tables and %i trailing bytes from the space for a frame",
  async (extra) => {
    const bytes = bink2Fixture(2);
    bytes.writeUInt32LE(60, 48);
    bytes.writeUInt32LE(124, 52);
    bytes.writeUInt32LE(188, 56);
    bytes.writeUInt32LE(129, 12);
    const result = await read(Buffer.concat([bytes, Buffer.alloc(extra)]));
    expect(result.metadata).toMatchObject({
      largest_frame_size: 129,
      extent_check: extra === 0 ? "consistent" : "trailing-bytes",
    });
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations).toContainEqual(
      expect.stringContaining("128 bytes of declared frame data"),
    );
    expect(result.contents.get("frame-offsets.bin")).toEqual(
      bytes.subarray(48, 60),
    );
    expect(result.contents.get("frames.bin")).toEqual(bytes.subarray(60));
  },
);

it("accepts a frame that exactly fills the declared frame region", async () => {
  const bytes = bink2Fixture(1, { revision: "h" });
  bytes.writeUInt32LE(52, 44);
  bytes.writeUInt32LE(116, 48);
  const result = await read(bytes);
  expect(result.coverage[0]).toEqual({ status: "complete", limitations: [] });
});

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
