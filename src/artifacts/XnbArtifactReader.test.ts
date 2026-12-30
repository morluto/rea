import { truncate } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import {
  collectEntriesWithCoverage,
  readArtifactEntries,
} from "../../tests/fixtures/artifactEntries.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { artifactReaderLimitMaximum } from "../domain/artifactReaderLimits.js";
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
        type_reader_count: 2,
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
        type_reader_count: null,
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

  it.each<[string, XnbFixtureOptions, number | null, number | null, string]>([
    [
      "a reader count past the payload",
      { declaredReaders: 100_000 },
      100_000,
      2,
      "type reader 2 at payload offset",
    ],
    [
      "a name longer than a payload the limit also cuts",
      {
        declaredReaders: 3,
        afterReaders: Buffer.concat([
          Buffer.from([0xa0, 0x8d, 0x06]),
          Buffer.alloc(70_000),
        ]),
      },
      3,
      2,
      "type reader 2 at payload offset",
    ],
    [
      "a negative reader count",
      { readers: [], declaredReaders: -1 },
      null,
      null,
      "type reader count at payload offset 0x0 is negative (-1)",
    ],
    [
      "a second name that is not UTF-8",
      {
        readers: [
          [XNB_FIXTURE_READER, 0],
          [Buffer.from([0xff, 0xfe]), 0],
        ],
      },
      2,
      1,
      "type reader 1 name at payload offset 0x35 is not UTF-8",
    ],
    [
      "a missing shared resource count",
      { afterReaders: Buffer.alloc(0) },
      2,
      2,
      "shared resource count at payload offset",
    ],
    [
      "a negative shared resource count",
      { afterReaders: Buffer.from([0xff, 0xff, 0xff, 0xff, 0x0f]) },
      2,
      2,
      "is negative (-1)",
    ],
    [
      "an overlong shared resource count",
      { afterReaders: Buffer.from([0xff, 0xff, 0xff, 0xff, 0x10]) },
      2,
      2,
      "is not a 7-bit encoded Int32",
    ],
  ])(
    "keeps the type readers read before %s",
    async (_, options, declared, listed, reason) => {
      const { coverage, metadata } = await read(xnb(options));
      expect(metadata).toMatchObject({
        type_reader_count: declared,
        shared_resource_count: null,
      });
      expect(metadata?.type_readers?.length ?? null).toBe(listed);
      expect(coverage[0]).toEqual({
        status: "unknown",
        limitations: [expect.stringContaining(reason)],
      });
      expect(coverage[0]?.limitations[0]).not.toContain("artifact_limits");
    },
  );

  it("names the limit and how to raise it when it cuts the list", async () => {
    const image = xnb({
      readers: [
        [XNB_FIXTURE_READER, 0],
        ["a".repeat(70_000), 0],
      ],
    });
    const { coverage, metadata } = await read(image);
    expect(metadata).toMatchObject({
      type_reader_count: 2,
      type_readers: [{ name: XNB_FIXTURE_READER, version: 0 }],
    });
    expect(coverage[0]?.limitations).toEqual([
      expect.stringMatching(
        /artifact_limits\.xnb\.manifest_bytes \(65536 bytes\)\. Select a larger value, up to \d+ bytes, to read more of the list\.$/u,
      ),
    ]);
    const raised = await readArtifactEntries(
      new XnbArtifactReader(await write(image), undefined, {
        manifest_bytes: 128 * 1024,
      }),
    );
    expect(raised.metadata?.type_readers).toHaveLength(2);
    expect(raised.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("does not suggest a limit that no call can select", async () => {
    const maximum = artifactReaderLimitMaximum(
      "artifact_limits.xnb.manifest_bytes",
    );
    const nameBytes = 0x2000_0000;
    expect(nameBytes).toBeGreaterThan(maximum);
    const image = xnb({
      declaredReaders: 3,
      afterReaders: Buffer.from([0x80, 0x80, 0x80, 0x80, 0x02]),
      sizeDelta: nameBytes + 4,
    });
    const path = await write(image);
    await truncate(path, image.length + nameBytes + 4);
    const reader = new XnbArtifactReader(path);
    try {
      const { coverage } = await collectEntriesWithCoverage(reader);
      expect(coverage[0]).toEqual({
        status: "unknown",
        limitations: [
          expect.stringMatching(
            new RegExp(
              `No larger value helps; the maximum is ${String(maximum)} bytes\\.$`,
              "u",
            ),
          ),
        ],
      });
    } finally {
      await reader.close();
    }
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

  it("recognizes an asset of the declared size without an ISO 9660 read", () => {
    const image = xnb({ afterReaders: Buffer.alloc(0x9000) });
    expect(
      recognizeArtifactFormat({
        prefix: image.subarray(0, 4096),
        fileSize: image.length,
      }),
    ).toMatchObject({ state: "recognized", format: "xnb" });
  });
});
