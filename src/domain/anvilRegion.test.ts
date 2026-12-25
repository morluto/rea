import { describe, expect, it } from "vitest";

import { hasAnvilRegionHeader, parseAnvilRegion } from "./anvilRegion.js";
import {
  anvilRegionFixture,
  ANVIL_TIMESTAMP,
  type AnvilFixtureChunk,
} from "./anvilRegion.fixture.js";
import { recognizeBoundedArtifactFormat } from "./artifactFormatRecognition.js";

const PREFIX = 8200;
const recognized = (bytes: Buffer, fileSize = bytes.length): boolean =>
  hasAnvilRegionHeader(bytes.subarray(0, PREFIX), fileSize);

describe("Anvil region recognition", () => {
  it("accepts a region from its tables and first chunk", () => {
    const region = anvilRegionFixture([
      { x: 0, z: 0, sector: 2 },
      { x: 31, z: 31, sector: 3 },
    ]);
    expect(recognized(region)).toBe(true);
    expect(
      recognizeBoundedArtifactFormat({
        prefix: region.subarray(0, PREFIX),
        fileSize: region.length,
        xmlPlistSignature: false,
      }),
    ).toBe("anvil-region");
  });

  it("accepts a first chunk without a timestamp", () => {
    expect(
      recognized(anvilRegionFixture([{ x: 1, z: 0, sector: 2, timestamp: 0 }])),
    ).toBe(true);
  });

  it("accepts a freed first sector when every chunk is timestamped", () => {
    expect(recognized(anvilRegionFixture([{ x: 1, z: 0, sector: 4 }]))).toBe(
      true,
    );
    expect(
      recognized(anvilRegionFixture([{ x: 1, z: 0, sector: 4, timestamp: 9 }])),
    ).toBe(false);
  });

  it("accepts a cut file only with both kinds of evidence", () => {
    const chunks = [
      { x: 0, z: 0, sector: 2 },
      { x: 1, z: 0, sector: 40 },
    ];
    expect(recognized(anvilRegionFixture(chunks, 3))).toBe(true);
    expect(
      recognized(
        anvilRegionFixture(
          chunks.map((chunk) => ({ ...chunk, timestamp: 0 })),
          3,
        ),
      ),
    ).toBe(false);
  });

  it.each([
    ["all-zero bytes", Buffer.alloc(3 * 4096)],
    ["repeated bytes", Buffer.alloc(3 * 4096, 0xff)],
    ["text", Buffer.alloc(3 * 4096, "plain text ")],
    ["a header alone", anvilRegionFixture([]).subarray(0, 8192)],
    [
      "overlapping chunks",
      anvilRegionFixture([
        { x: 0, z: 0, sector: 2, sectors: 2 },
        { x: 1, z: 0, sector: 3 },
      ]),
    ],
    [
      "a chunk inside the tables",
      anvilRegionFixture([{ x: 0, z: 0, sector: 1 }]),
    ],
    [
      "a first chunk that does not fit its sectors",
      anvilRegionFixture([
        { x: 0, z: 0, sector: 2, timestamp: 0, length: 9000 },
      ]),
    ],
    [
      "a first chunk with an undefined compression type",
      anvilRegionFixture([{ x: 0, z: 0, sector: 2, timestamp: 0, type: 9 }]),
    ],
  ])("rejects %s", (_name, bytes) => {
    expect(recognized(bytes)).toBe(false);
  });

  it("does not outrank an executable header", () => {
    const region = anvilRegionFixture(
      [
        { x: 0, z: 0, sector: 0x4d5a90, timestamp: ANVIL_TIMESTAMP },
        { x: 1, z: 0, sector: 2 },
      ],
      3,
    );
    expect(recognized(region)).toBe(true);
    expect(
      recognizeBoundedArtifactFormat({
        prefix: region.subarray(0, PREFIX),
        fileSize: region.length,
        xmlPlistSignature: false,
      }),
    ).not.toBe("anvil-region");
  });
});

const limitationsOf = async (bytes: Buffer) => {
  const result = await parseAnvilRegion(bytes.length, {
    read: (offset, length) =>
      Promise.resolve(bytes.subarray(offset, offset + length)),
    scanPadding: (ranges) =>
      Promise.resolve(
        ranges.map(({ offset, length }) =>
          bytes.subarray(offset, offset + length).some((byte) => byte !== 0)
            ? "nonzero"
            : "zero",
        ),
      ),
  });
  return { result, text: result.limitations.join(" ") };
};

describe("Anvil region layout", () => {
  it("reports free sectors as bytes no chunk covers", async () => {
    const { result, text } = await limitationsOf(
      anvilRegionFixture([{ x: 0, z: 0, sector: 3 }], 6),
    );
    expect(result.complete).toBe(false);
    expect(text).toContain(
      "12288 byte(s) in 2 range(s) starting at offset 8192",
    );
    expect(result.metadata).toMatchObject({ free_sector_count: 3 });
  });

  it("reports a chunk whose allocated sectors extend past the file end", async () => {
    const full = anvilRegionFixture([{ x: 0, z: 0, sector: 2, sectors: 2 }]);
    const cut = full.subarray(0, 9000);
    expect(recognized(cut)).toBe(true);
    const { result, text } = await limitationsOf(cut);
    expect(result.complete).toBe(false);
    expect(text).toContain(
      "1 Anvil chunk(s) declare a sector allocation that ends past the file; the first is chunk (0, 0).",
    );
    expect(result.regions.map((region) => region.path)).toEqual([
      "chunks/0.0.zlib",
    ]);
  });

  it("reports a truncated allocation for an external chunk marker", async () => {
    const full = anvilRegionFixture([
      { x: 0, z: 0, sector: 2, type: 0x82, payload: Buffer.alloc(0) },
    ]);
    const { result, text } = await limitationsOf(full.subarray(0, 9000));
    expect(result.regions).toEqual([]);
    expect(result.metadata.external_chunks).toEqual([
      { x: 0, z: 0, compression_type: 2, compression: "zlib" },
    ]);
    expect(text).toContain(
      "declare a sector allocation that ends past the file",
    );
    expect(text).toContain("are stored in separate .mcc files");
  });

  it("reports nonzero bytes after a payload, not zero padding", async () => {
    const region = anvilRegionFixture([
      { x: 0, z: 0, sector: 2, sectors: 20 },
      { x: 4, z: 1, sector: 22 },
    ]);
    region[22 * 4096 - 1] = 1;
    const { result, text } = await limitationsOf(region);
    expect(result.complete).toBe(false);
    expect(result.limitations).toHaveLength(1);
    expect(text).toContain("1 Anvil chunk(s) have nonzero bytes after");
    expect(text).toContain("chunk (0, 0)");
  });

  it.each<[string, AnvilFixtureChunk, string, number]>([
    [
      "an external chunk",
      { x: 1, z: 0, sector: 3, type: 0x82, payload: Buffer.alloc(0) },
      "stored in separate .mcc files",
      0,
    ],
    ["a zero length", { x: 1, z: 0, sector: 3, length: 0 }, "zero length", 0],
    [
      "a length past its sectors",
      { x: 1, z: 0, sector: 3, length: 4093 },
      "more bytes than their allocated sectors",
      0,
    ],
    [
      "a negative length",
      { x: 1, z: 0, sector: 3, length: 0xffff_ffff },
      "more bytes than their allocated sectors",
      0,
    ],
    [
      "an undefined compression type",
      { x: 1, z: 0, sector: 3, type: 9 },
      "unrecognized compression type",
      1,
    ],
  ])("keeps other chunks beside %s", async (_name, chunk, expected, extra) => {
    const { result, text } = await limitationsOf(
      anvilRegionFixture([{ x: 0, z: 0, sector: 2 }, chunk]),
    );
    expect(result.complete).toBe(false);
    expect(text).toContain(expected);
    expect(text).toContain("chunk (1, 0)");
    expect(result.regions).toHaveLength(1 + extra);
  });

  it("names external chunks in the root metadata", async () => {
    const { result } = await limitationsOf(
      anvilRegionFixture([
        { x: 6, z: 9, sector: 2, type: 0x82, payload: Buffer.alloc(0) },
      ]),
    );
    expect(result.metadata).toMatchObject({
      located_chunk_count: 1,
      listed_chunk_count: 0,
      external_chunks: [
        { x: 6, z: 9, compression_type: 2, compression: "zlib" },
      ],
    });
  });

  it("reports chunks cut off by the end of the file", async () => {
    const region = anvilRegionFixture([
      { x: 0, z: 0, sector: 2 },
      { x: 1, z: 0, sector: 3 },
      { x: 2, z: 0, sector: 4 },
    ]);
    const { result, text } = await limitationsOf(
      region.subarray(0, 3 * 4096 + 6),
    );
    expect(text).toContain("2 Anvil chunk(s) extend past the end of the file");
    expect(result.regions.map((entry) => entry.path)).toEqual([
      "chunks/0.0.zlib",
    ]);
  });
});
