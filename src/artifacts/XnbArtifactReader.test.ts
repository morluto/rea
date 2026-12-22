import { describe, expect, it } from "vitest";

import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { recognizeArtifactFormat } from "../domain/artifactFormatRecognition.js";
import { xnbMetadataSchema } from "../domain/formatMetadata/xnbMetadata.js";
import {
  XNB_FIXTURE_READER,
  xnb,
  type XnbFixtureOptions,
} from "../domain/xnb.fixture.js";
import { XnbArtifactReader } from "./XnbArtifactReader.js";

const write = (bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-xnb-", "sprite.xnb", bytes);

const read = async (bytes: Buffer) =>
  readArtifactEntries(new XnbArtifactReader(await write(bytes)));

const recognize = (prefix: Buffer) =>
  recognizeArtifactFormat({
    prefix,
    fileSize: prefix.length,
    espFlashLayout: false,
  });

describe("XNB reader", () => {
  it.each([4, 5])(
    "reports the header and type readers of version %i",
    async (version) => {
      const image = xnb({ version });
      const result = await read(image);
      expect(result.coverage).toEqual([
        { status: "complete", limitations: [] },
      ]);
      expect(xnbMetadataSchema.parse(result.metadata)).toEqual({
        kind: "xnb",
        file_bytes: image.length,
        declared_file_bytes: image.length,
        platform: "w",
        format_version: version,
        flags: 1,
        hi_def: true,
        compression: "none",
        decompressed_bytes: null,
        type_readers: [
          { name: XNB_FIXTURE_READER, version: 0 },
          { name: `Example.${"Long".repeat(40)}`, version: -2 },
        ],
        shared_resource_count: 1,
      });
      expect(
        result.contents.get("payload.bin")?.equals(image.subarray(10)),
      ).toBe(true);
    },
  );

  it.each([
    [0x80, "lzx"],
    [0x41, "lz4"],
  ])(
    "keeps a payload with flags %i compressed as %s",
    async (flags, compression) => {
      const image = xnb({ flags });
      const result = await read(image);
      expect(result.metadata).toMatchObject({
        compression,
        decompressed_bytes: 0x4000,
        type_readers: null,
        shared_resource_count: null,
      });
      expect(result.coverage[0]).toEqual({
        status: "unknown",
        limitations: [expect.stringContaining("was not decompressed")],
      });
      expect(
        result.contents.get("payload.bin")?.equals(image.subarray(14)),
      ).toBe(true);
    },
  );

  it.each<[string, XnbFixtureOptions, string]>([
    [
      "a reader count past the payload",
      { declaredReaders: 100_000 },
      "ends or is malformed",
    ],
    [
      "a name that is not UTF-8",
      { readers: [[Buffer.from([0xff, 0xfe]), 0]] },
      "not UTF-8",
    ],
    [
      "a list longer than the limit",
      { readers: [["a".repeat(70_000), 0]] },
      "artifact_limits.xnb.manifest_bytes",
    ],
  ])("reports %s without type readers", async (_, options, reason) => {
    const result = await read(xnb(options));
    expect(result.metadata).toMatchObject({ type_readers: null });
    expect(result.coverage[0]).toEqual({
      status: "unknown",
      limitations: [expect.stringContaining(reason)],
    });
  });

  it("names a declared size that disagrees with the file", async () => {
    const { coverage } = await read(xnb({ sizeDelta: 7 }));
    expect(coverage[0]?.limitations).toEqual([
      expect.stringContaining("The header declares"),
    ]);
  });

  it("refuses a header cut short", async () => {
    await expect(read(xnb().subarray(0, 8))).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: { kind: "truncated", format: "xnb", offset: 8 },
    });
  });

  it("recognizes only a known version with a platform character", async () => {
    expect(await parseBinaryTarget(await write(xnb()))).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "xnb" },
    });
    expect(recognize(xnb({ version: 6 }))).toBeUndefined();
    expect(recognize(xnb({ platform: " " }))).toBeUndefined();
  });
});
