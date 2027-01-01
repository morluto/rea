import {
  entryRegions,
  readArtifactEntries,
} from "../../../tests/fixtures/artifactEntries.js";
import { recognitionInput } from "../../../tests/fixtures/artifactFormatRecognition.js";

import { describe, expect, it } from "vitest";

import { parseBinaryTarget } from "../../application/BinaryTargetResolver.js";

import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { recognizeArtifactFormat } from "../../domain/artifactFormatRecognition.js";
import { isTruncatedRiffXma2Selection } from "../../domain/mediaAssetFormats.js";
import {
  MediaAssetArtifactReader,
  type MediaAssetFormat,
} from "./MediaAssetArtifactReader.js";
import { oggOpusLayout, riffXma2Layout } from "./MediaAssetLayouts.js";
import {
  bink2Fixture,
  oggOpusCommentFixture,
  oggOpusFixture,
  oggPage,
  opusHeadPacket,
  opusTagsPacket,
  oggOpusManyTagsPagesFixture,
  oggOpusSpannedTagsFixture,
  riffChunk as chunk,
  riffWave as riff,
  riffXma2Fixture,
  vulkanPipelineCacheFixture,
} from "./mediaAsset.fixture.js";

const write = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-media-asset-", name, bytes);

const read = async (
  format: MediaAssetFormat,
  bytes: Buffer,
  limits?: { readonly region_count: number },
) => {
  const reader = new MediaAssetArtifactReader(
    await write(`asset.${format}`, bytes),
    format,
    undefined,
    limits,
  );
  return readArtifactEntries(reader);
};

const expectCoverageLimitation = (
  result: Awaited<ReturnType<typeof read>>,
  text: string,
) => {
  expect(
    result.coverage[0]?.limitations.some((line) => line.includes(text)),
  ).toBe(true);
};

describe("media asset recognition", () => {
  it.each([
    ["ogg-opus", oggOpusFixture()],
    ["riff-xma2", riffXma2Fixture()],
    ["bink2", bink2Fixture()],
    ["vulkan-pipeline-cache", vulkanPipelineCacheFixture()],
  ] as const)("recognizes %s from its leading bytes", (format, bytes) => {
    expect(recognizeArtifactFormat(recognitionInput(bytes))).toMatchObject({
      state: "recognized",
      format,
    });
  });

  it("claims a Bink 2 magic-only header and resolves the file as bink2", async () => {
    const bytes = Buffer.from("KB2", "latin1");
    expect(recognizeArtifactFormat(recognitionInput(bytes))).toMatchObject({
      state: "recognized",
      format: "bink2",
    });
    const path = await write("magic-only.bin", bytes);
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { format: "bink2" },
    });
  });

  it("does not claim a Bink 2 header whose revision is out of range", () => {
    const bytes = Buffer.from("KB2A", "latin1");
    expect(recognizeArtifactFormat(recognitionInput(bytes))?.format).not.toBe(
      "bink2",
    );
  });

  it("reports a Bink 2 magic-only header as truncated", async () => {
    const bytes = Buffer.from("KB2", "latin1");
    await expect(read("bink2", bytes)).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "bink2",
        offset: 0,
        extent: { availableBytes: 3, requiredBytes: 44 },
      },
    });
  });

  it("claims an Ogg capture header cut before OpusHead and resolves the file as ogg-opus", async () => {
    const bytes = Buffer.from("OggS", "latin1");
    expect(recognizeArtifactFormat(recognitionInput(bytes))).toMatchObject({
      state: "recognized",
      format: "ogg-opus",
    });
    const path = await write("magic-only.ogg", bytes);
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { format: "ogg-opus" },
    });
  });

  it.each(["O", "Og", "Ogg"])(
    "claims an Ogg capture magic cut to %j and resolves the file as ogg-opus",
    async (magic) => {
      const bytes = Buffer.from(magic, "latin1");
      expect(recognizeArtifactFormat(recognitionInput(bytes))).toMatchObject({
        state: "recognized",
        format: "ogg-opus",
      });
      const path = await write("cut-capture-magic.ogg", bytes);
      expect(await parseBinaryTarget(path)).toMatchObject({
        ok: true,
        value: { format: "ogg-opus" },
      });
    },
  );

  it("reports an Ogg file cut inside its capture magic as truncated", async () => {
    await expect(
      read("ogg-opus", Buffer.from("Ogg", "latin1")),
    ).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "ogg-opus",
        offset: 0,
        extent: { availableBytes: 3, requiredBytes: 27 },
      },
    });
  });

  it("does not claim bytes that differ inside the Ogg capture magic", () => {
    expect(
      recognizeArtifactFormat(recognitionInput(Buffer.from("OggX", "latin1")))
        ?.format,
    ).not.toBe("ogg-opus");
  });

  it("reports an Ogg capture header cut before its first page as truncated", async () => {
    const bytes = Buffer.from("OggS", "latin1");
    await expect(read("ogg-opus", bytes)).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "ogg-opus",
        offset: 0,
        extent: { availableBytes: 4, requiredBytes: 27 },
      },
    });
  });

  it("only claims an incomplete Ogg Opus identifier at the measured file end", () => {
    const bytes = oggOpusFixture();
    const prefix = bytes.subarray(0, 31);
    expect(recognizeArtifactFormat(recognitionInput(prefix))?.format).toBe(
      "ogg-opus",
    );
    expect(
      recognizeArtifactFormat({ prefix, fileSize: bytes.length })?.format,
    ).not.toBe("ogg-opus");
  });

  it("does not claim a cut Ogg identifier whose observed bytes are not Opus", () => {
    const bytes = oggOpusFixture().subarray(0, 31);
    bytes.write("Vor", 28, "latin1");
    expect(recognizeArtifactFormat(recognitionInput(bytes))?.format).not.toBe(
      "ogg-opus",
    );
  });

  it("does not claim a cut Ogg segment table that proves a shorter first packet", () => {
    const bytes = oggOpusFixture().subarray(0, 28);
    bytes[26] = 2;
    bytes[27] = 7;
    expect(recognizeArtifactFormat(recognitionInput(bytes))?.format).not.toBe(
      "ogg-opus",
    );
  });

  it("keeps codec identity unknown for a RIFF prefix without the complete tag", () => {
    const whole = riffXma2Fixture();
    for (const length of [4, 8, 12, 16, 20, 21]) {
      const bytes = whole.subarray(0, length);
      expect(recognizeArtifactFormat(recognitionInput(bytes))?.format).not.toBe(
        "riff-xma2",
      );
      expect(isTruncatedRiffXma2Selection("audio.XMA", bytes, length)).toBe(
        true,
      );
      expect(
        isTruncatedRiffXma2Selection("audio.xma2", bytes, whole.length),
      ).toBe(false);
      expect(isTruncatedRiffXma2Selection("audio.wav", bytes, length)).toBe(
        false,
      );
    }
    const incompatible = Buffer.from(whole.subarray(0, 12));
    incompatible.write("AVI ", 8, "latin1");
    expect(
      isTruncatedRiffXma2Selection(
        "audio.xma",
        incompatible,
        incompatible.length,
      ),
    ).toBe(false);
  });

  it("reports a physically short first RIFF chunk header with its actual extent", async () => {
    const bytes = riffXma2Fixture().subarray(0, 16);
    await expect(read("riff-xma2", bytes)).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "riff-xma2",
        offset: 12,
        field: "fmt chunk header",
        extent: { availableBytes: 4, requiredBytes: 8 },
      },
    });
    const emptyForm = Buffer.from(bytes);
    emptyForm.writeUInt32LE(4, 4);
    await expect(read("riff-xma2", emptyForm)).rejects.toMatchObject({
      parseFailure: { kind: "malformed", offset: 12 },
    });
  });

  it("does not claim a plain PCM WAVE as XMA2", () => {
    const bytes = riffXma2Fixture();
    bytes.writeUInt16LE(1, 20);
    expect(recognizeArtifactFormat(recognitionInput(bytes))?.format).not.toBe(
      "riff-xma2",
    );
  });

  it("does not claim Ogg without OpusHead", () => {
    const bytes = oggOpusFixture();
    bytes.write("Vorbis\0\0", 28, "latin1");
    expect(recognizeArtifactFormat(recognitionInput(bytes))?.format).not.toBe(
      "ogg-opus",
    );
  });
});

describe("Ogg Opus headers", () => {
  it.each([0, 1, 2, 15])(
    "reads compatible OpusHead version %i",
    async (version) => {
      const result = await read("ogg-opus", oggOpusFixture(version));
      expect(result.metadata).toMatchObject({
        channel_count: 2,
        pre_skip: 312,
        input_sample_rate: 48_000,
        mapping_family: 0,
        vendor: "test",
        extent_check: "consistent",
      });
      expect(result.entries.map(({ path }) => path)).toEqual([
        "pages/0.bin",
        "pages/1.bin",
        "audio.bin",
      ]);
      expect(result.coverage).toEqual([
        { status: "complete", limitations: [] },
      ]);
    },
  );

  it.each([16, 32, 64, 128, 255])(
    "refuses incompatible OpusHead version %i",
    async (version) => {
      await expect(
        read("ogg-opus", oggOpusFixture(version)),
      ).rejects.toMatchObject({
        parseFailure: { kind: "malformed", format: "ogg-opus" },
      });
    },
  );

  it("reports OpusHead facts, vendor and page regions", async () => {
    const bytes = oggOpusFixture();
    const result = await read("ogg-opus", bytes);
    expect(result.metadata).toMatchObject({
      kind: "ogg-opus",
      channel_count: 2,
      pre_skip: 312,
      input_sample_rate: 48_000,
      output_gain: 0,
      mapping_family: 0,
      vendor: "test",
      page_sequences: [0, 1],
      serials: [0x1234, 0x1234],
      extent_check: "consistent",
    });
    expect(entryRegions(result.entries).map((row) => row.path)).toEqual([
      "pages/0.bin",
      "pages/1.bin",
      "audio.bin",
    ]);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it.each([
    [
      "missing comment count",
      opusTagsPacket(Buffer.from("enc")).subarray(0, -4),
    ],
    ["short comment count", opusTagsPacket(Buffer.from("enc")).subarray(0, -2)],
    [
      "missing comment length",
      opusTagsPacket(Buffer.from("enc"), [Buffer.from("TITLE=song")]).subarray(
        0,
        19,
      ),
    ],
    [
      "short comment length",
      opusTagsPacket(Buffer.from("enc"), [Buffer.from("TITLE=song")]).subarray(
        0,
        21,
      ),
    ],
    [
      "short comment body",
      opusTagsPacket(Buffer.from("enc"), [Buffer.from("TITLE=song")]).subarray(
        0,
        -1,
      ),
    ],
    [
      "short second comment",
      opusTagsPacket(Buffer.from("enc"), [
        Buffer.alloc(0),
        Buffer.from("ARTIST=test"),
      ]).subarray(0, -1),
    ],
    [
      "spanned short comment",
      opusTagsPacket(Buffer.from("enc"), [Buffer.alloc(300, 0x41)]).subarray(
        0,
        -1,
      ),
    ],
  ])("reports OpusTags with %s as truncated", async (_name, packet) => {
    const result = await read("ogg-opus", oggOpusCommentFixture(packet));
    expect(result.metadata).toMatchObject({
      vendor: "enc",
      extent_check: "truncated",
    });
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations.length).toBeGreaterThan(0);
    expect(result.entries.some(({ path }) => path === "audio.bin")).toBe(false);
    expect(
      result.contents
        .get("pages/0.bin")
        ?.equals(oggPage(0, 0n, opusHeadPacket(), 2)),
    ).toBe(true);
    expect(result.contents.has("pages/1.bin")).toBe(true);
  });

  it.each([
    ["empty comment list", opusTagsPacket(Buffer.from("enc"))],
    ["empty comment", opusTagsPacket(Buffer.from("enc"), [Buffer.alloc(0)])],
    [
      "multiple comments",
      opusTagsPacket(Buffer.from("enc"), [
        Buffer.from("TITLE=song"),
        Buffer.alloc(0),
        Buffer.from("ARTIST=test"),
      ]),
    ],
    [
      "padding",
      Buffer.concat([
        opusTagsPacket(Buffer.from("enc")),
        Buffer.from([1, 0x42, 0x43]),
      ]),
    ],
    [
      "comment count across pages",
      opusTagsPacket(Buffer.alloc(241, 0x41), [Buffer.from("TITLE=song")]),
    ],
    [
      "comment length across pages",
      opusTagsPacket(Buffer.alloc(238, 0x41), [Buffer.from("TITLE=song")]),
    ],
    [
      "comment count at page boundary",
      opusTagsPacket(Buffer.alloc(243, 0x41), [Buffer.from("TITLE=song")]),
    ],
    [
      "comment length at page boundary",
      opusTagsPacket(Buffer.alloc(239, 0x41), [Buffer.from("TITLE=song")]),
    ],
    [
      "comment body across pages",
      opusTagsPacket(Buffer.from("enc"), [Buffer.alloc(510, 0x41)]),
    ],
  ])("accepts OpusTags with %s", async (_name, packet) => {
    const result = await read("ogg-opus", oggOpusCommentFixture(packet));
    expect(result.metadata).toMatchObject({ extent_check: "consistent" });
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(result.entries.some(({ path }) => path === "audio.bin")).toBe(true);
  });

  it.each([
    [
      "missing vendor length",
      "vendor length",
      opusTagsPacket(Buffer.from("enc")).subarray(0, 10),
    ],
    [
      "short vendor string",
      "vendor string",
      opusTagsPacket(Buffer.alloc(100, 0x41)).subarray(0, 52),
    ],
    [
      "vendor string past the delivery bound",
      "vendor string",
      opusTagsPacket(Buffer.alloc(5000, 0x41)).subarray(0, 4012),
    ],
  ])("reports OpusTags with %s as truncated", async (_name, field, packet) => {
    const result = await read("ogg-opus", oggOpusCommentFixture(packet));
    expect(result.metadata).toMatchObject({
      vendor: null,
      extent_check: "truncated",
    });
    expect(result.coverage[0]?.status).toBe("unknown");
    const audioPage = oggPage(0, 960n, Buffer.from([0xf8, 0xff, 0xfe]), 4);
    const packetEnd = oggOpusCommentFixture(packet).length - audioPage.length;
    expect(
      result.coverage[0]?.limitations.filter((line) =>
        line.includes("OpusTags"),
      ),
    ).toEqual([
      `The OpusTags packet ends at offset ${String(packetEnd)} before its ${field}; later bytes were not classified as audio.`,
    ]);
    expect(result.entries.some(({ path }) => path === "audio.bin")).toBe(false);
  });

  it.each([false, true])(
    "checks OpusTags beyond the vendor delivery bound (truncated: %s)",
    async (truncated) => {
      const packet = opusTagsPacket(Buffer.alloc(5000, 0x41), [
        Buffer.from("TITLE=song"),
      ]);
      const result = await read(
        "ogg-opus",
        oggOpusCommentFixture(truncated ? packet.subarray(0, -1) : packet),
      );
      expect(result.metadata).toMatchObject({
        vendor: null,
        extent_check: truncated ? "truncated" : "consistent",
      });
      expect(result.coverage[0]?.status).toBe(
        truncated ? "unknown" : "complete",
      );
      expect(result.entries.some(({ path }) => path === "audio.bin")).toBe(
        !truncated,
      );
    },
  );

  it.each([
    [opusHeadPacket(0), "zero output channels"],
    [opusHeadPacket(3), "mono or stereo"],
    [opusHeadPacket(9, 1, [5, 4, 0, 1, 2, 3, 4, 5, 6, 7, 8]), "eight channels"],
    [opusHeadPacket(1, 255, [0, 0, 255]), "zero streams"],
    [opusHeadPacket(1, 255, [1, 2, 0]), "more coupled streams"],
    [opusHeadPacket(1, 255, [255, 1, 0]), "exceeds 255"],
    [opusHeadPacket(2, 255, [1, 0, 0, 1]), "output 1 selects index 1"],
  ] as const)("reports routing %s (%s)", async (head, reason) => {
    const result = await read(
      "ogg-opus",
      Buffer.concat([
        oggPage(0, 0n, head, 2),
        oggPage(1, 0n, opusTagsPacket(Buffer.from("enc")), 0),
      ]),
    );
    expectCoverageLimitation(result, reason);
    expect(result.metadata).toMatchObject({
      channel_count: head[9],
      vendor: "enc",
    });
  });

  it("reports the stream routing declared by a 5.1 OpusHead", async () => {
    const packet = opusHeadPacket(6, 1, [4, 2, 0, 4, 1, 2, 3, 5]);
    const result = await read(
      "ogg-opus",
      Buffer.concat([
        oggPage(0, 0n, packet, 2),
        oggPage(1, 0n, opusTagsPacket(Buffer.from("enc")), 0),
      ]),
    );
    expect(result.metadata).toMatchObject({
      channel_count: 6,
      mapping_family: 1,
      channel_mapping_table: {
        stream_count: 4,
        coupled_stream_count: 2,
        output_channel_map: [0, 4, 1, 2, 3, 5],
      },
    });
  });

  it.each([2, 255])(
    "preserves repeated and silent output indices for family %i",
    async (family) => {
      const packet = opusHeadPacket(4, family, [2, 0, 0, 255, 1, 0]);
      const result = await read("ogg-opus", oggPage(0, 0n, packet, 2));
      expect(result.metadata).toMatchObject({
        mapping_family: family,
        channel_mapping_table: {
          stream_count: 2,
          coupled_stream_count: 0,
          output_channel_map: [0, 255, 1, 0],
        },
      });
    },
  );

  it.each([0, 3, 240])(
    "does not invent indexed routing for family %i",
    async (family) => {
      const packet =
        family === 0
          ? opusHeadPacket()
          : opusHeadPacket(1, family, [1, 0, 1, 0]);
      const result = await read("ogg-opus", oggPage(0, 0n, packet, 2));
      expect(result.metadata).not.toHaveProperty("channel_mapping_table");
    },
  );

  it.each([false, true])(
    "rejects an incomplete mapping within OpusHead (following packet: %s)",
    async (followingPacket) => {
      const short = opusHeadPacket(6, 1, [4, 2, 0, 4, 1, 2, 3]);
      const page = followingPacket
        ? oggPage(0, 0n, Buffer.concat([short, Buffer.from([5])]), 2, {
            segmentSizes: [short.length, 1],
          })
        : oggPage(0, 0n, short, 2);
      const bytes = Buffer.concat([
        page,
        oggPage(1, 0n, opusTagsPacket(Buffer.from("enc")), 0),
      ]);
      await expect(read("ogg-opus", bytes)).rejects.toMatchObject({
        parseFailure: {
          kind: "malformed",
          format: "ogg-opus",
          offset: 27 + page[26]! + short.length,
        },
      });
    },
  );

  it("reports a cut-off later page as truncated coverage after OpusHead", async () => {
    const whole = oggOpusFixture();
    const first = 27 + whole[26]! + whole[27]!;
    const result = await read("ogg-opus", whole.subarray(0, first + 10));
    expect(result.metadata).toMatchObject({
      kind: "ogg-opus",
      channel_count: 2,
      vendor: null,
      pages_read: 1,
      extent_check: "truncated",
    });
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it("keeps bytes after an unrecognized Opus comment packet unclassified", async () => {
    const head = oggPage(0, 0n, opusHeadPacket(), 2);
    const other = oggPage(1, 0n, Buffer.from("not a comment header"), 0);
    const payload = oggPage(2, 960n, Buffer.from([0xfc, 1, 2]), 4);
    const result = await read(
      "ogg-opus",
      Buffer.concat([head, other, payload]),
    );
    expect(result.metadata).toMatchObject({
      vendor: null,
      pages_read: 1,
      extent_check: "trailing-bytes",
    });
    expect(result.coverage[0]?.status).toBe("unknown");
    expect([...result.contents.keys()]).toEqual(["pages/0.bin"]);
  });

  it.each([
    [2, 2, 0, "expected Ogg page sequence 1"],
    [2, 1, 1, "continued-packet flag"],
    [2, 1, 2, "Unexpected beginning-of-stream"],
    [6, 1, 0, "stream ends on OpusHead"],
    [3, 1, 0, "continuing a previous packet"],
  ] as const)("stops at %i/%i/%i (%s)", async (flags, seq, next, reason) => {
    const result = await read(
      "ogg-opus",
      Buffer.concat([
        oggPage(0, 0n, opusHeadPacket(), flags),
        oggPage(seq, 0n, opusTagsPacket(Buffer.from("enc")), next),
        oggPage(3, 960n, Buffer.from([1]), 4),
      ]),
    );
    expectCoverageLimitation(result, reason);
    expect(result.metadata).toMatchObject({ vendor: null, pages_read: 1 });
    expect([...result.contents.keys()]).toEqual(["pages/0.bin"]);
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it.each([
    [1n, 0n, "OpusHead granule"],
    [0n, 1n, "OpusTags granule"],
  ] as const)("reports granules %s and %s (%s)", async (head, tags, reason) => {
    const result = await read(
      "ogg-opus",
      Buffer.concat([
        oggPage(0, head, opusHeadPacket(), 2),
        oggPage(1, tags, opusTagsPacket(Buffer.from("enc")), 0),
      ]),
    );
    expectCoverageLimitation(result, reason);
    expect(result.metadata).toMatchObject({ vendor: "enc" });
  });

  it.each([0, 1, 236])(
    "requires an isolated OpusHead packet (%i extra bytes)",
    async (size) => {
      const head = opusHeadPacket();
      const extra = Buffer.alloc(size);
      const page = oggPage(0, 0n, Buffer.concat([head, extra]), 2, {
        segmentSizes: head.length + size === 255 ? [255] : [head.length, size],
      });
      const result = await read(
        "ogg-opus",
        Buffer.concat([
          page,
          oggPage(1, 0n, opusTagsPacket(Buffer.from("enc")), 0),
          oggPage(2, 960n, Buffer.from([1]), 4),
        ]),
      );
      expect(result.metadata).toMatchObject({ vendor: null, pages_read: 1 });
      expect([...result.contents.keys()]).toEqual(["pages/0.bin"]);
      expect(result.coverage[0]?.status).toBe("unknown");
    },
  );

  it.each([true, false])(
    "does not cross the OpusTags stream end (split: %s)",
    async (split) => {
      const tags = opusTagsPacket(
        Buffer.from("enc"),
        split ? [Buffer.alloc(300)] : [],
      );
      const result = await read(
        "ogg-opus",
        Buffer.concat([
          oggPage(0, 0n, opusHeadPacket(), 2),
          oggPage(1, split ? -1n : 0n, tags.subarray(0, 255), 4),
          ...(split ? [oggPage(2, 0n, tags.subarray(255), 1)] : []),
          oggPage(3, 960n, Buffer.from([1]), 4),
        ]),
      );
      expectCoverageLimitation(result, "stream ends");
      expect(result.metadata).toMatchObject({
        vendor: split ? null : "enc",
        pages_read: 2,
      });
      expect([...result.contents.keys()]).toEqual([
        "pages/0.bin",
        "pages/1.bin",
      ]);
      expect(result.coverage[0]?.status).toBe("unknown");
    },
  );

  it.each([
    [-1n, -1n, undefined],
    [42n, 0n, 47],
    [-1n, 0n, 330],
  ] as const)(
    "checks granules %s and %s on unfinished OpusTags pages",
    async (first, middle, invalidOffset) => {
      const tags = opusTagsPacket(Buffer.alloc(280, 0x41), [
        Buffer.alloc(260, 0x42),
      ]);
      const audio = oggPage(4, 960n, Buffer.from([0xfc, 1, 2]), 4);
      const result = await read(
        "ogg-opus",
        Buffer.concat([
          oggPage(0, 0n, opusHeadPacket(), 2),
          oggPage(1, first, tags.subarray(0, 255), 0),
          oggPage(2, middle, tags.subarray(255, 510), 1),
          oggPage(3, 0n, tags.subarray(510), 1),
          audio,
        ]),
      );
      if (invalidOffset === undefined)
        expect(result.coverage[0]?.limitations).toEqual([]);
      else {
        expectCoverageLimitation(
          result,
          "OpusTags granule position must be -1",
        );
        expect(result.coverage[0]?.limitations).toEqual([
          expect.stringContaining(`offset ${String(invalidOffset)}.`),
        ]);
      }
      expect(result.metadata).toMatchObject({
        vendor: "A".repeat(280),
        pages_read: 4,
      });
      expect(result.contents.get("audio.bin")).toEqual(audio);
    },
  );

  it("keeps spanned OpusTags pages out of audio.bin", async () => {
    const bytes = oggOpusSpannedTagsFixture();
    const result = await read("ogg-opus", bytes);
    expect(result.metadata).toMatchObject({
      kind: "ogg-opus",
      vendor: "A".repeat(280),
      pages_read: 3,
      extent_check: "consistent",
    });
    expect(entryRegions(result.entries).map((row) => row.path)).toEqual([
      "pages/0.bin",
      "pages/1.bin",
      "pages/2.bin",
      "audio.bin",
    ]);
    expect(result.contents.get("audio.bin")).toEqual(
      bytes.subarray(bytes.length - (27 + 1 + 3)),
    );
    expect(result.contents.get("audio.bin")?.includes(0xab)).toBe(true);
    expect(result.contents.get("audio.bin")?.includes(0x41)).toBe(false);
  });

  it.each([
    {
      boundary: "a fresh packet",
      flags: 0,
      sequence: 2,
      diagnostic: "continued-packet flag",
    },
    {
      boundary: "a page sequence gap",
      flags: 1,
      sequence: 3,
      diagnostic: "expected Ogg page sequence 2",
    },
  ])("keeps OpusTags incomplete after $boundary", async (test) => {
    const tags = opusTagsPacket(Buffer.from("short"), [
      Buffer.from(`TITLE=${"x".repeat(300)}`),
    ]);
    const result = await read(
      "ogg-opus",
      oggOpusSpannedTagsFixture({ ...test, tags }),
    );
    expect(result.metadata).toMatchObject({
      kind: "ogg-opus",
      vendor: null,
      page_sequences: [0, 1],
      extent_check: "trailing-bytes",
    });
    expect([...result.contents.keys()]).toEqual(["pages/0.bin", "pages/1.bin"]);
    expect(result.coverage[0]).toMatchObject({
      status: "unknown",
      limitations: expect.arrayContaining([
        expect.stringContaining(test.diagnostic),
      ]),
    });
  });

  it("inventories many OpusTags continuation pages with bounded CRC reads", async () => {
    const tagPages = 48;
    const bytes = oggOpusManyTagsPagesFixture(tagPages);
    expect(bytes.length).toBeGreaterThan(190_000);
    const result = await read("ogg-opus", bytes, {
      region_count: tagPages + 4,
    });
    expect(result.metadata).toMatchObject({
      kind: "ogg-opus",
      vendor: "short",
      pages_read: tagPages + 2,
      extent_check: "consistent",
    });
    expect(result.entries).toHaveLength(tagPages + 3);
    const audio = result.contents.get("audio.bin");
    expect(audio?.includes(0xab)).toBe(true);
    expect(audio?.includes(0x5a)).toBe(false);

    let totalReadBytes = 0;
    let maxReadLength = 0;
    const layout = await oggOpusLayout(
      bytes.subarray(0, 64),
      bytes.length,
      async (offset, length) => {
        const chunk = bytes.subarray(offset, offset + length);
        totalReadBytes += chunk.length;
        maxReadLength = Math.max(maxReadLength, chunk.length);
        return chunk;
      },
      { region_count: tagPages + 4 },
    );
    expect(layout.metadata.vendor).toBe("short");
    expect(layout.regions).toHaveLength(tagPages + 3);
    expect(layout.regionsExamined).toBe("complete");
    expect(maxReadLength).toBeLessThanOrEqual(27 + 255 + 255 * 255);
    expect(totalReadBytes).toBeLessThanOrEqual(bytes.length);
  });

  it("reports truncated when the first Ogg page payload is cut off", async () => {
    const whole = oggOpusFixture();
    const firstHeader = 27 + whole[26]!;
    const declaredPayload = whole[27]!;
    await expect(
      read("ogg-opus", whole.subarray(0, firstHeader + declaredPayload - 1)),
    ).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "ogg-opus",
        extent: {
          availableBytes: firstHeader + declaredPayload - 1,
          requiredBytes: firstHeader + declaredPayload,
        },
      },
    });
  });

  it("reads OpusTags from the OpusHead stream across another stream's pages", async () => {
    const bytes = Buffer.concat([
      oggPage(0, 0n, opusHeadPacket(), 2),
      oggPage(0, 0n, Buffer.from("other-stream-header"), 2, {
        serial: 0x9999,
      }),
      oggPage(1, 0n, opusTagsPacket(Buffer.from("enc")), 0),
      oggPage(2, 960n, Buffer.from([0xfc, 1, 2]), 4),
    ]);
    const result = await read("ogg-opus", bytes);
    expect(result.metadata).toMatchObject({
      vendor: "enc",
      serials: [0x1234, 0x9999, 0x1234],
      pages_read: 3,
    });
    expectCoverageLimitation(result, "belong to other logical streams");
  });

  it("reports an OpusTags vendor that is not UTF-8 instead of dropping it silently", async () => {
    const bytes = Buffer.concat([
      oggPage(0, 0n, opusHeadPacket(), 2),
      oggPage(1, 0n, opusTagsPacket(Buffer.from([0xff, 0xfe])), 0),
    ]);
    const result = await read("ogg-opus", bytes);
    expect(result.metadata).toMatchObject({ vendor: null });
    expectCoverageLimitation(result, "not valid UTF-8");
  });

  it.each([
    { suffix: [0xc3, 0xa9], valid: true },
    { suffix: [0xc3, 0x20], valid: false },
    { suffix: [0xc3], valid: false },
  ])(
    "checks omitted OpusTags vendors ending with $suffix across pages",
    async ({ suffix, valid }) => {
      const vendor = Buffer.concat([
        Buffer.alloc(17 * 255 - 12 - 1, 0x41),
        Buffer.from(suffix),
      ]);
      const tags = opusTagsPacket(vendor, [
        Buffer.from("TITLE=demo"),
        Buffer.from([0xff]),
      ]);
      const result = await read("ogg-opus", oggOpusCommentFixture(tags));
      expect(result.metadata).toMatchObject({
        vendor: null,
        extent_check: "consistent",
      });
      expect(result.contents.has("audio.bin")).toBe(true);
      expectCoverageLimitation(result, "4096-byte vendor fact bound");
      expectCoverageLimitation(result, "user comment 2 is not valid UTF-8");
      expect(
        result.coverage[0]?.limitations.some((line) =>
          line.includes("vendor string is not valid UTF-8"),
        ),
      ).toBe(!valid);
    },
  );

  it("checks each OpusTags comment independently and identifies the first invalid one", async () => {
    const tags = opusTagsPacket(Buffer.from("enc"), [
      Buffer.from("TITLE=demo"),
      Buffer.from([0xc3]),
      Buffer.from([0xa9]),
    ]);
    const result = await read("ogg-opus", oggOpusCommentFixture(tags));
    expect(result.coverage[0]?.limitations).toEqual([
      expect.stringContaining("OpusTags user comment 2 is not valid UTF-8"),
    ]);
    expect(result.metadata).toMatchObject({
      vendor: "enc",
      extent_check: "consistent",
    });
    expect(result.contents.has("audio.bin")).toBe(true);
  });

  it.each([true, false])(
    "checks UTF-8 across OpusTags pages and ignores binary padding (valid: %s)",
    async (valid) => {
      const prefix = Buffer.from("TITLE=".padEnd(231, "a"));
      const comment = Buffer.concat([
        prefix,
        Buffer.from([0xc3, valid ? 0xa9 : 0x20]),
      ]);
      const tags = Buffer.concat([
        opusTagsPacket(Buffer.from("enc"), [comment]),
        Buffer.from([0xff]),
      ]);
      const result = await read("ogg-opus", oggOpusCommentFixture(tags));
      expect(result.metadata).toMatchObject({ pages_read: 3 });
      if (valid) expect(result.coverage[0]?.limitations).toEqual([]);
      else
        expectCoverageLimitation(
          result,
          "OpusTags user comment 1 is not valid UTF-8",
        );
    },
  );

  it("reports an OpusHead page without the beginning-of-stream flag", async () => {
    const bytes = Buffer.concat([
      oggPage(0, 0n, opusHeadPacket(), 0),
      oggPage(1, 0n, opusTagsPacket(Buffer.from("enc")), 0),
    ]);
    const result = await read("ogg-opus", bytes);
    expectCoverageLimitation(result, "beginning-of-stream flag");
  });

  it.each(["head", "tags", "both"] as const)(
    "reports %s header page CRC32 mismatches with unknown coverage",
    async (which) => {
      const head = oggPage(0, 0n, opusHeadPacket(), 2);
      const tags = oggPage(1, 0n, opusTagsPacket(Buffer.from("enc")), 0);
      const audio = oggPage(2, 960n, Buffer.from([0xfc, 1, 2]), 4);
      const bytes = Buffer.concat([head, tags, audio]);
      if (which !== "tags") bytes.writeUInt32LE(0xdeadbeef, 22);
      if (which !== "head") bytes.writeUInt32LE(0xdeadbeef, head.length + 22);
      const result = await read("ogg-opus", bytes);
      expect(result.metadata).toMatchObject({
        channel_count: 2,
        input_sample_rate: 48_000,
        vendor: "enc",
        extent_check: "consistent",
      });
      expect([...result.contents.keys()]).toEqual([
        "pages/0.bin",
        "pages/1.bin",
        "audio.bin",
      ]);
      expect(result.coverage[0]?.status).toBe("unknown");
      expectCoverageLimitation(
        result,
        which === "both"
          ? "2 examined Ogg page(s) fail their RFC 3533 CRC32 check, the first at offset 0"
          : `1 examined Ogg page(s) fail their RFC 3533 CRC32 check, the first at offset ${String(which === "head" ? 0 : head.length)}`,
      );
      expect(
        result.coverage[0]?.limitations.filter((line) =>
          line.includes("CRC32"),
        ),
      ).toHaveLength(1);
    },
  );

  it("reports CRC32 mismatches on other-stream and spanned OpusTags pages", async () => {
    const head = oggPage(0, 0n, opusHeadPacket(), 2);
    const other = oggPage(0, 0n, Buffer.from("other-stream-header"), 2, {
      serial: 0x9999,
    });
    const tags = oggPage(1, 0n, opusTagsPacket(Buffer.from("enc")), 0);
    const interleaved = Buffer.concat([head, other, tags]);
    interleaved.writeUInt32LE(0xdeadbeef, head.length + 22);
    const otherResult = await read("ogg-opus", interleaved);
    expect(otherResult.coverage[0]?.status).toBe("unknown");
    expectCoverageLimitation(
      otherResult,
      `first at offset ${String(head.length)}`,
    );

    const spanned = Buffer.from(oggOpusSpannedTagsFixture());
    const firstTagsEnd = head.length + 27 + 1 + 255;
    spanned.writeUInt32LE(0xdeadbeef, firstTagsEnd + 22);
    const spannedResult = await read("ogg-opus", spanned);
    expect(spannedResult.metadata).toMatchObject({
      vendor: "A".repeat(280),
      extent_check: "consistent",
    });
    expect(spannedResult.coverage[0]?.status).toBe("unknown");
    expectCoverageLimitation(
      spannedResult,
      `first at offset ${String(firstTagsEnd)}`,
    );
  });

  it("checks OpusTags continuation pages beyond the vendor prefix", async () => {
    const bytes = Buffer.from(oggOpusManyTagsPagesFixture(48));
    const audioAt = bytes.length - (27 + 1 + 1);
    const lastTagsAt = bytes.lastIndexOf("OggS", audioAt - 1);
    bytes[audioAt - 1] = bytes[audioAt - 1]! ^ 0xff;
    const result = await read("ogg-opus", bytes, { region_count: 52 });
    expect(result.metadata).toMatchObject({ vendor: "short" });
    expect(result.coverage[0]?.status).toBe("unknown");
    expectCoverageLimitation(result, `first at offset ${String(lastTagsAt)}`);
  });

  it("does not claim audio page CRC32 verification", async () => {
    const bytes = Buffer.from(oggOpusFixture());
    const audioAt = bytes.length - (27 + 1 + 61);
    bytes.writeUInt32LE(0xdeadbeef, audioAt + 22);
    const result = await read("ogg-opus", bytes);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });
});

describe("RIFF XMA2 headers", () => {
  it.each([
    [2, 0, "zero channels"],
    [4, 0, "zero sample rate"],
    [18, 0, "zero streams"],
    [18, 3, "one or two channels"],
    [2, 3, "one or two channels"],
    [32, 32_769, "playback starts beyond"],
    [36, 32_769, "playback ends beyond"],
  ] as const)("reports fmt[%i] = %i (%s)", async (at, value, reason) => {
    const bytes = riffXma2Fixture();
    if (at === 2 || at === 18) bytes.writeUInt16LE(value, 20 + at);
    else bytes.writeUInt32LE(value, 20 + at);
    const result = await read("riff-xma2", bytes);
    expectCoverageLimitation(result, reason);
    expect(result.metadata).toMatchObject({ extent_check: "consistent" });
    expect(result.contents.get("chunks/1.data")).toEqual(bytes.subarray(80));
  });

  it("reports fmt tag 0x166 fields, XMA2 extras and chunk regions", async () => {
    const result = await read("riff-xma2", riffXma2Fixture());
    expect(result.metadata).toMatchObject({
      kind: "riff-xma2",
      format_tag: 0x166,
      channels: 2,
      samples_per_sec: 48_000,
      block_align: 2048,
      bits_per_sample: 16,
      fmt_extra_bytes: 34,
      xma2: {
        num_streams: 1,
        channel_mask: 3,
        samples_encoded: 32_768,
        bytes_per_block: 0,
        play_begin: 0,
        play_length: 0,
        loop_begin: 0,
        loop_length: 0,
        loop_count: 4,
        encoder_version: 1,
        block_count: 1,
      },
      extent_check: "consistent",
      chunks: [
        { id: "fmt ", offset: 20, length: 52 },
        { id: "data", offset: 80, length: 4096 },
      ],
    });
    expect(entryRegions(result.entries)).toEqual([
      { path: "chunks/0.fmt", byteOffset: 20, declaredSize: 52 },
      { path: "chunks/1.data", byteOffset: 80, declaredSize: 4096 },
    ]);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("reports a truncated data chunk as a size mismatch while keeping declared chunk metadata", async () => {
    const whole = riffXma2Fixture(4096);
    const result = await read("riff-xma2", whole.subarray(0, 200));
    expect(result.metadata).toMatchObject({
      kind: "riff-xma2",
      extent_check: "truncated",
      chunks: [
        { id: "fmt ", offset: 20, length: 52 },
        { id: "data", offset: 80, length: 4096 },
      ],
    });
    expect(entryRegions(result.entries)).toEqual([
      { path: "chunks/0.fmt", byteOffset: 20, declaredSize: 52 },
    ]);
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it("reports a RIFF/XMA2 file cut inside its fmt chunk as truncated rather than missing", async () => {
    const whole = riffXma2Fixture(64);
    await expect(
      read("riff-xma2", whole.subarray(0, 40)),
    ).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "riff-xma2",
        offset: 20,
      },
    });
  });

  it("reports a cut-off RIFF header as truncated rather than malformed", async () => {
    await expect(
      read("riff-xma2", Buffer.from("RIFFWAV", "latin1")),
    ).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "riff-xma2",
        offset: 0,
        extent: { availableBytes: 7, requiredBytes: 12 },
      },
    });
  });

  it("does not invent WAVE members past the declared RIFF end", async () => {
    const base = riffXma2Fixture(64);
    const trailing = chunk("LIST", Buffer.from("adtl", "latin1"));
    const bytes = Buffer.concat([base, trailing]);
    const result = await read("riff-xma2", bytes);
    expect(result.metadata).toMatchObject({
      kind: "riff-xma2",
      extent_check: "trailing-bytes",
      chunks: [
        { id: "fmt ", offset: 20, length: 52 },
        { id: "data", offset: 80, length: 64 },
      ],
    });
    expect(entryRegions(result.entries).map((row) => row.path)).toEqual([
      "chunks/0.fmt",
      "chunks/1.data",
    ]);
    expectCoverageLimitation(result, "follow the last declared");
  });

  it("treats a partial trailing chunk header inside the RIFF form as incomplete", async () => {
    const whole = riffXma2Fixture(64);
    const bytes = Buffer.from(whole.subarray(0, 20 + 52 + 4));
    bytes.writeUInt32LE(bytes.length - 8, 4);
    const result = await read("riff-xma2", bytes);
    expect(result.metadata).toMatchObject({
      kind: "riff-xma2",
      extent_check: "truncated",
      chunks: [{ id: "fmt ", offset: 20, length: 52 }],
    });
    expect(result.coverage[0]?.status).toBe("unknown");
    expectCoverageLimitation(result, "partial RIFF chunk header");
  });
});

const fmt = (): Buffer => riffXma2Fixture().subarray(12, 12 + 8 + 52);

describe("XMA2 block counts", () => {
  const twoBlocks = () => {
    const format = fmt();
    format.writeUInt32LE(4096, 8 + 28);
    format.writeUInt16LE(2, 8 + 50);
    return format;
  };

  it.each([
    [4096, "unknown"],
    [6144, "complete"],
    [8192, "complete"],
    [10_240, "unknown"],
  ] as const)(
    "checks two 4096-byte XMA2 blocks against %i data bytes",
    async (length, status) => {
      const data = Buffer.alloc(length, 2);
      const result = await read(
        "riff-xma2",
        riff([twoBlocks(), chunk("data", data)]),
      );
      expect(result.metadata).toMatchObject({
        extent_check: "consistent",
        xma2: { bytes_per_block: 4096, block_count: 2 },
      });
      expect(result.coverage[0]?.status).toBe(status);
      if (status === "unknown")
        expectCoverageLimitation(result, "XMA2 block count of 2");
      else expect(result.coverage[0]?.limitations).toEqual([]);
      expect(result.contents.get("chunks/1.data")?.equals(data)).toBe(true);
    },
  );

  it.each([
    [0, "unknown"],
    [4, "unknown"],
    [7, "unknown"],
    [8, "complete"],
    [12, "unknown"],
  ] as const)(
    "checks two XMA2 blocks against %i seek bytes excluding RIFF padding",
    async (length, status) => {
      const seek = Buffer.alloc(length, 1);
      const bytes = riff([
        twoBlocks(),
        chunk("seek", seek),
        Buffer.alloc(length % 2),
        chunk("data", Buffer.alloc(6144)),
      ]);
      const result = await read("riff-xma2", bytes);
      expect(result.metadata).toMatchObject({ extent_check: "consistent" });
      expect(result.coverage[0]?.status).toBe(status);
      if (status === "unknown")
        expectCoverageLimitation(result, "requires 8 bytes in the seek table");
      else expect(result.coverage[0]?.limitations).toEqual([]);
      expect(result.contents.get("chunks/1.seek")?.equals(seek)).toBe(true);
    },
  );

  it("checks the seek length independently of the data block size", async () => {
    const bytes = riff([
      fmt(),
      chunk("data", Buffer.alloc(2048)),
      chunk("seek", Buffer.alloc(8)),
    ]);
    const result = await read("riff-xma2", bytes);
    expect(result.coverage[0]?.status).toBe("unknown");
    expectCoverageLimitation(result, "requires 4 bytes in the seek table");
  });

  it.each(["data", "seek"])(
    "does not assume a unique %s chunk when the next header is missing",
    async (id) => {
      const payload = Buffer.alloc(id === "data" ? 4096 : 4, 1);
      const other =
        id === "data"
          ? chunk("seek", Buffer.alloc(8))
          : chunk("data", Buffer.alloc(8192));
      const part = chunk(id, payload);
      const whole = riff([twoBlocks(), other, part, part]);
      const result = await read("riff-xma2", whole.subarray(0, -part.length));
      expect(result.metadata).toMatchObject({
        extent_check: "truncated",
        xma2: { block_count: 2 },
      });
      expect(result.coverage).toEqual([
        {
          status: "unknown",
          limitations: [expect.stringContaining("the file is truncated")],
        },
      ]);
      expect(result.contents.get(`chunks/2.${id}`)?.equals(payload)).toBe(true);
    },
  );

  it("checks a complete RIFF form even when another data chunk follows it", async () => {
    const data = chunk("data", Buffer.alloc(4096));
    const bytes = Buffer.concat([riff([twoBlocks(), data]), data]);
    const result = await read("riff-xma2", bytes);
    expect(result.metadata).toMatchObject({ extent_check: "trailing-bytes" });
    expectCoverageLimitation(result, "XMA2 block count of 2");
  });

  it("does not treat either of two seek chunks as the entire table", async () => {
    const seek = chunk("seek", Buffer.alloc(4));
    const result = await read(
      "riff-xma2",
      riff([twoBlocks(), seek, seek, chunk("data", Buffer.alloc(8192))]),
    );
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });
});

describe("RIFF chunks preceding the WAVE format", () => {
  const leading = () => [
    chunk("JUNK", Buffer.of(1, 2, 3)),
    Buffer.of(0),
    chunk("LIST", Buffer.from("INFO")),
  ];

  it("resolves XMA2 after padded chunks only once the tag is visible", async () => {
    const bytes = riff([...leading(), fmt(), chunk("data", Buffer.of(7, 8))]);
    const path = await write("music.wav", bytes);
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "riff-xma2" },
    });
    const classify = (end: number) =>
      recognizeArtifactFormat({
        prefix: bytes.subarray(0, end),
        fileSize: bytes.length,
      })?.format;
    expect(classify(45)).not.toBe("riff-xma2");
    expect(classify(46)).toBe("riff-xma2");
  });

  it("keeps leading RIFF chunks and numbers the fmt and data in file order", async () => {
    const data = Buffer.of(7, 8);
    const bytes = riff([...leading(), fmt(), chunk("data", data)]);
    const result = await read("riff-xma2", bytes);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(result.metadata).toMatchObject({
      xma2: { num_streams: 1, samples_encoded: 32_768 },
      chunks: [
        { id: "JUNK", offset: 20, length: 3 },
        { id: "LIST", offset: 32, length: 4 },
        { id: "fmt ", offset: 44, length: 52 },
        { id: "data", offset: 104, length: 2 },
      ],
    });
    expect([...result.contents]).toEqual([
      ["chunks/0.JUNK", Buffer.of(1, 2, 3)],
      ["chunks/1.LIST", Buffer.from("INFO")],
      ["chunks/2.fmt", fmt().subarray(8)],
      ["chunks/3.data", data],
    ]);
  });

  it("reads empty leading chunks without overlapping the next header", async () => {
    const empty = Array.from({ length: 32 }, () =>
      chunk("JUNK", Buffer.alloc(0)),
    );
    const bytes = riff([...empty, fmt()]);
    const header = bytes.subarray(0, 12);
    let totalRead = header.length;
    const layout = await riffXma2Layout(
      header,
      bytes.length,
      async (offset, length) => {
        totalRead += length;
        return bytes.subarray(offset, offset + length);
      },
      { region_count: empty.length + 1 },
    );
    expect(layout.metadata.format_tag).toBe(0x166);
    expect(totalRead).toBeLessThanOrEqual(bytes.length);
  });

  it("refuses a wave list before fmt when selecting the reader directly", async () => {
    const bytes = riff([chunk("LIST", Buffer.from("wavl")), fmt()]);
    await expect(read("riff-xma2", bytes)).rejects.toThrow(
      /audio data precedes/u,
    );
  });

  it("only recognizes the first top-level WAVE format before audio data", () => {
    const pcm = fmt();
    pcm.writeUInt16LE(1, 8);
    for (const bytes of [
      riff([chunk("JUNK", fmt())]),
      Buffer.concat([riff(leading()), fmt()]),
      riff([...leading(), pcm, fmt()]),
      riff([...leading(), chunk("data", Buffer.of(1, 2)), fmt()]),
      riff([chunk("LIST", Buffer.from("wavl")), fmt()]),
    ]) {
      expect(recognizeArtifactFormat(recognitionInput(bytes))?.format).not.toBe(
        "riff-xma2",
      );
    }
  });

  it("reports only further fmt chunks after the first XMA2 format", async () => {
    const other = fmt();
    other.writeUInt16LE(1, 8);
    const result = await read("riff-xma2", riff([...leading(), fmt(), other]));
    expectCoverageLimitation(result, "1 further fmt");
    expect(result.metadata).toMatchObject({ format_tag: 0x166 });
  });

  it("keeps the actual fmt offset when a leading chunk precedes a cut header", async () => {
    const bytes = riff([...leading(), fmt()]).subarray(0, 46);
    await expect(read("riff-xma2", bytes)).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        offset: 44,
        extent: { availableBytes: 2, requiredBytes: 52 },
      },
    });
  });
});

describe("RIFF chunk framing", () => {
  it.each([
    {
      bytesAfterXma2: 6,
      extent: "consistent",
      status: "complete",
      limitations: [],
    },
    {
      bytesAfterXma2: 0,
      extent: "truncated",
      status: "unknown",
      limitations: [expect.stringContaining("40 extra bytes")],
    },
  ])(
    "checks a 40-byte fmt extension with $bytesAfterXma2 bytes after the known fields",
    async ({ bytesAfterXma2, extent, status, limitations }) => {
      const payload = Buffer.concat([
        fmt().subarray(8),
        Buffer.alloc(bytesAfterXma2, 0x7b),
      ]);
      payload.writeUInt16LE(40, 16);
      const audio = Buffer.from([1, 2, 3, 4]);
      const result = await read(
        "riff-xma2",
        riff([chunk("fmt ", payload), chunk("data", audio)]),
      );
      expect(result.metadata).toMatchObject({
        extent_check: extent,
        fmt_extra_bytes: 40,
        xma2: { num_streams: 1, samples_encoded: 32_768 },
      });
      expect(result.coverage).toEqual([{ status, limitations }]);
      expect(result.contents.get("chunks/0.fmt")?.equals(payload)).toBe(true);
      expect(result.contents.get("chunks/1.data")?.equals(audio)).toBe(true);
    },
  );

  it("keeps an odd final chunk whose pad byte is omitted at the form end", async () => {
    const bytes = riff([fmt(), chunk("data", Buffer.from([1, 2, 3]))]);
    const result = await read("riff-xma2", bytes);
    expect(result.metadata).toMatchObject({ extent_check: "consistent" });
    expect(
      result.contents.get("chunks/1.data")?.equals(Buffer.from([1, 2, 3])),
    ).toBe(true);
    expectCoverageLimitation(result, "without its pad byte");
  });

  it("reports nonzero RIFF chunk alignment pad bytes as unknown coverage while keeping zero-padded chunks complete", async () => {
    const paddedChunk = (id: string, payload: Buffer, pad: number): Buffer =>
      Buffer.concat([chunk(id, payload), Buffer.from([pad])]);
    const zeroPadded = riff([
      fmt(),
      paddedChunk("data", Buffer.from([1, 2, 3]), 0),
    ]);
    const clean = await read("riff-xma2", zeroPadded);
    expect(clean.metadata).toMatchObject({ extent_check: "consistent" });
    expect(clean.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(
      clean.contents.get("chunks/1.data")?.equals(Buffer.from([1, 2, 3])),
    ).toBe(true);

    const single = Buffer.from(zeroPadded);
    const firstPadOffset = 12 + fmt().length + 8 + 3;
    single[firstPadOffset] = 0x41;
    const oneBad = await read("riff-xma2", single);
    expect(oneBad.metadata).toMatchObject({ extent_check: "consistent" });
    expect(
      oneBad.contents.get("chunks/1.data")?.equals(Buffer.from([1, 2, 3])),
    ).toBe(true);
    expect(oneBad.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          `1 nonzero RIFF chunk alignment pad byte(s), first at offset ${String(firstPadOffset)}, were not exposed as entries.`,
        ],
      },
    ]);

    const multi = riff([
      fmt(),
      paddedChunk("JUNK", Buffer.from([0xaa]), 0x42),
      paddedChunk("data", Buffer.from([1, 2, 3]), 0x43),
    ]);
    const twoBad = await read("riff-xma2", multi);
    expect(twoBad.metadata).toMatchObject({ extent_check: "consistent" });
    expect(twoBad.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          `2 nonzero RIFF chunk alignment pad byte(s), first at offset ${String(12 + fmt().length + 8 + 1)}, were not exposed as entries.`,
        ],
      },
    ]);
  });

  it("names a chunk with a non-alphanumeric FourCC by index, keeping its ID", async () => {
    const bytes = riff([fmt(), chunk("../x", Buffer.from([7, 7]))]);
    const result = await read("riff-xma2", bytes);
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "chunks/0.fmt",
      "chunks/1.bin",
    ]);
    expect(result.metadata).toMatchObject({
      chunks: [{ id: "fmt " }, { id: "../x" }],
    });
  });
});

describe("Bink 2 header offsets", () => {
  it("reads header words at the offsets FFmpeg's Bink demuxer uses", async () => {
    const bytes = Buffer.alloc(48 + 3 * 4 + 0x20);
    bytes.write("KB2j", 0, "latin1");
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.writeUInt32LE(2, 8);
    bytes.writeUInt32LE(0x11, 12);
    bytes.writeUInt32LE(0xdead_beef, 16);
    bytes.writeUInt32LE(640, 20);
    bytes.writeUInt32LE(360, 24);
    bytes.writeUInt32LE(24_000, 28);
    bytes.writeUInt32LE(1001, 32);
    bytes.writeUInt32LE(0x10, 36);
    bytes.writeUInt32LE(0, 40);
    bytes.writeUInt32LE(0xffff_ffff, 44);
    const result = await read("bink2", bytes);
    expect(result.metadata).toMatchObject({
      frame_count: 2,
      largest_frame_size: 0x11,
      width: 640,
      height: 360,
      fps_numerator: 24_000,
      fps_denominator: 1001,
      video_flags: 0x10,
      audio_track_count: 0,
      audio_tracks: [],
      frame_offset_table_offset: 48,
      frame_offset_table_bytes: 12,
    });
    expect(entryRegions(result.entries)).toEqual([
      { path: "frame-offsets.bin", byteOffset: 48, declaredSize: 12 },
      { path: "frames.bin", byteOffset: 60, declaredSize: 0x20 },
    ]);
  });
});

describe("Bink 2 headers", () => {
  it("reports revision, frames, dimensions, fps and the offset table", async () => {
    const bytes = bink2Fixture(10);
    const tableBytes = 44;
    const tableOffset = 48;
    const framesOffset = tableOffset + tableBytes;
    const expectedTable = bytes.subarray(tableOffset, framesOffset);
    const expectedFrames = bytes.subarray(framesOffset);
    expect(bytes.length).toBe(48 + tableBytes + 10 * 0x40);
    const result = await read("bink2", bytes);
    expect(result.metadata).toMatchObject({
      kind: "bink2",
      revision: "j".charCodeAt(0),
      revision_char: "j",
      frame_count: 10,
      width: 1280,
      height: 720,
      fps_numerator: 30,
      fps_denominator: 1,
      frame_offset_table_offset: tableOffset,
      frame_offset_table_bytes: tableBytes,
      extent_check: "consistent",
    });
    expect(entryRegions(result.entries)).toEqual([
      {
        path: "frame-offsets.bin",
        byteOffset: tableOffset,
        declaredSize: tableBytes,
      },
      {
        path: "frames.bin",
        byteOffset: framesOffset,
        declaredSize: expectedFrames.length,
      },
    ]);
    expect(result.contents.get("frame-offsets.bin")).toEqual(expectedTable);
    expect(result.contents.get("frames.bin")).toEqual(expectedFrames);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("places the frame-offset table after the audio track tables", async () => {
    const tracks = [
      { maxDecodedSize: 4096, sampleRate: 48_000, flags: 0x3000, trackId: 7 },
      { maxDecodedSize: 2048, sampleRate: 22_050, flags: 0x1000, trackId: 9 },
    ];
    const bytes = bink2Fixture(3, { revision: "h", tracks });
    const result = await read("bink2", bytes);
    expect(result.metadata).toMatchObject({
      audio_track_count: 2,
      audio_tracks: [
        {
          max_decoded_size: 4096,
          sample_rate: 48_000,
          flags: 0x3000,
          track_id: 7,
        },
        {
          max_decoded_size: 2048,
          sample_rate: 22_050,
          flags: 0x1000,
          track_id: 9,
        },
      ],
      frame_offset_table_offset: 68,
      frame_offset_table_bytes: 16,
      extent_check: "consistent",
    });
    expect(result.contents.get("frame-offsets.bin")).toEqual(
      bytes.subarray(68, 84),
    );
  });

  it("does not place tables for an unknown revision", async () => {
    const result = await read("bink2", bink2Fixture(3, { revision: "z" }));
    expect(result.metadata).toMatchObject({
      revision_char: "z",
      frame_count: 3,
      audio_tracks: null,
      frame_offset_table_offset: null,
      frame_offset_table_bytes: null,
    });
    expect(result.entries).toEqual([]);
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations[0]).toContain(
      "is not a revision FFmpeg's Bink demuxer reads",
    );
  });

  it("does not place tables when reference readers disagree about video flags", async () => {
    const bytes = bink2Fixture(3);
    bytes.writeUInt32LE(0x0000_0004, 36);
    const result = await read("bink2", bytes);
    expect(result.metadata).toMatchObject({
      video_flags: 4,
      frame_offset_table_offset: null,
    });
    expect(result.entries).toEqual([]);
    expect(result.coverage[0]?.limitations[0]).toContain(
      "reference readers disagree",
    );
  });

  it("refuses more audio tracks than Bink demuxers accept", async () => {
    const bytes = bink2Fixture(1);
    bytes.writeUInt32LE(257, 40);
    await expect(read("bink2", bytes)).rejects.toMatchObject({
      parseFailure: { kind: "malformed", format: "bink2", offset: 40 },
    });
  });

  it("reports a truncated frame-offset table without inventing frame bytes", async () => {
    const result = await read("bink2", bink2Fixture(10).subarray(0, 60));
    expect(result.metadata).toMatchObject({
      kind: "bink2",
      extent_check: "truncated",
    });
    expect(result.entries.map((entry) => entry.path)).toEqual([]);
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it("reports truncated when tables do not fit a matching declared size", async () => {
    const bytes = bink2Fixture(10).subarray(0, 64);
    bytes.writeUInt32LE(bytes.length - 8, 4);
    const result = await read("bink2", bytes);
    expect(result.metadata).toMatchObject({
      kind: "bink2",
      extent_check: "truncated",
      frame_offset_table_offset: 48,
      frame_offset_table_bytes: 44,
    });
    expect(result.entries).toEqual([]);
    expect(result.coverage[0]?.status).toBe("unknown");
    expectCoverageLimitation(result, "header tables end at offset");
  });

  it("does not treat bytes past the declared end as audio track facts", async () => {
    const bytes = bink2Fixture(1, {
      revision: "j",
      tracks: [
        {
          maxDecodedSize: 0x1111,
          sampleRate: 48_000,
          flags: 0x3000,
          trackId: 7,
        },
      ],
    });
    bytes.writeUInt32LE(40, 4);
    const result = await read("bink2", bytes);
    expect(result.metadata).toMatchObject({
      kind: "bink2",
      audio_track_count: 1,
      audio_tracks: null,
      frame_offset_table_offset: null,
      frame_offset_table_bytes: null,
      declared_size_field: 40,
      extent_check: "trailing-bytes",
    });
    expect(result.entries).toEqual([]);
    expect(result.coverage[0]?.status).toBe("unknown");
    expectCoverageLimitation(result, "audio track tables end at offset");
  });

  it("does not claim trailing bytes beyond the declared end as frames", async () => {
    const base = bink2Fixture(10);
    const tableOffset = 48;
    const tableBytes = 44;
    const framesOffset = tableOffset + tableBytes;
    const trailing = Buffer.alloc(128, 0xee);
    const bytes = Buffer.concat([base, trailing]);
    const result = await read("bink2", bytes);
    expect(result.metadata).toMatchObject({
      kind: "bink2",
      extent_check: "trailing-bytes",
      frame_offset_table_offset: tableOffset,
      frame_offset_table_bytes: tableBytes,
    });
    expect(entryRegions(result.entries)).toEqual([
      {
        path: "frame-offsets.bin",
        byteOffset: tableOffset,
        declaredSize: tableBytes,
      },
      {
        path: "frames.bin",
        byteOffset: framesOffset,
        declaredSize: base.length - framesOffset,
      },
    ]);
    expect(result.contents.get("frames.bin")).toEqual(
      base.subarray(framesOffset),
    );
    expectCoverageLimitation(result, "follow the last declared");
  });

  it("reports a cut-off Bink 2 header as truncated rather than malformed", async () => {
    const cut = Buffer.from("KB2j\0\0\0\0", "latin1");
    expect(
      recognizeArtifactFormat({ prefix: cut, fileSize: cut.length }),
    ).toMatchObject({ state: "recognized", format: "bink2" });
    await expect(read("bink2", cut)).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "bink2",
        offset: 0,
        extent: { availableBytes: 8, requiredBytes: 44 },
      },
    });
  });
});

describe("Vulkan pipeline cache headers", () => {
  it("reports VersionOne facts and an opaque body", async () => {
    const result = await read(
      "vulkan-pipeline-cache",
      vulkanPipelineCacheFixture(),
    );
    expect(result.metadata).toMatchObject({
      kind: "vulkan-pipeline-cache",
      header_size: 32,
      header_version: 1,
      vendor_id: 0x1002,
      device_id: 0x73bf,
      pipeline_cache_uuid: "000102030405060708090a0b0c0d0e0f",
      opaque_offset: 32,
      opaque_bytes: 2000,
      extent_check: "consistent",
    });
    expect(entryRegions(result.entries)).toEqual([
      { path: "header.bin", byteOffset: 0, declaredSize: 32 },
      { path: "opaque.bin", byteOffset: 32, declaredSize: 2000 },
    ]);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("refuses a VersionOne claim when headerSize is not 32", async () => {
    const bytes = vulkanPipelineCacheFixture();
    bytes.writeUInt32LE(40, 0);
    await expect(read("vulkan-pipeline-cache", bytes)).rejects.toMatchObject({
      parseFailure: {
        kind: "malformed",
        format: "vulkan-pipeline-cache",
        offset: 0,
      },
    });
  });

  it("reports a cut-off Vulkan pipeline cache header as truncated rather than malformed", async () => {
    const prefix = vulkanPipelineCacheFixture().subarray(0, 16);
    await expect(read("vulkan-pipeline-cache", prefix)).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "vulkan-pipeline-cache",
        offset: 0,
        extent: { availableBytes: 16, requiredBytes: 32 },
      },
    });
  });
});

describe("Vulkan pipeline cache signature cuts", () => {
  it("recognizes a header cut before its last signature byte as truncated", async () => {
    const cut = Buffer.from([0x20, 0, 0, 0, 1, 0, 0]);
    expect(
      recognizeArtifactFormat({ prefix: cut, fileSize: cut.length }),
    ).toMatchObject({ state: "recognized", format: "vulkan-pipeline-cache" });
    await expect(read("vulkan-pipeline-cache", cut)).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "vulkan-pipeline-cache",
        offset: 0,
        extent: { availableBytes: 7, requiredBytes: 32 },
      },
    });
  });
});

describe("media asset region admission", () => {
  it("refuses an Ogg walk past region_count with a raisable limit", async () => {
    const bytes = oggOpusSpannedTagsFixture();
    await expect(
      read("ogg-opus", bytes, { region_count: 2 }),
    ).rejects.toMatchObject({
      readerLimit: {
        parameter: "artifact_limits.media_asset.region_count",
        effective_value: 2,
        unit: "count",
        update_mode: "parameter",
      },
    });
    const raised = await read("ogg-opus", bytes, { region_count: 4 });
    expect(raised.coverage[0]?.status).toBe("complete");
  });

  it("refuses a RIFF chunk walk past region_count", async () => {
    await expect(
      read("riff-xma2", riffXma2Fixture(), { region_count: 1 }),
    ).rejects.toMatchObject({
      readerLimit: {
        parameter: "artifact_limits.media_asset.region_count",
        effective_value: 1,
      },
    });
  });

  it("counts fixed-layout regions against the same admission", async () => {
    await expect(
      read("vulkan-pipeline-cache", vulkanPipelineCacheFixture(), {
        region_count: 1,
      }),
    ).rejects.toMatchObject({
      readerLimit: {
        parameter: "artifact_limits.media_asset.region_count",
        required_value: 2,
      },
    });
  });
});

describe("incomplete media asset headers", () => {
  it("reports an Ogg Opus file that ends after OpusHead as truncated, not complete", async () => {
    const bytes = oggPage(0, 0n, opusHeadPacket(), 2);
    const result = await read("ogg-opus", bytes);
    expect(result.metadata).toMatchObject({ extent_check: "truncated" });
    expect(result.coverage[0]?.status).toBe("unknown");
    expectCoverageLimitation(result, "before the OpusTags packet");
  });

  it.each([
    ["riff-xma2", riffXma2Fixture().subarray(0, 22)],
    ["vulkan-pipeline-cache", vulkanPipelineCacheFixture().subarray(0, 8)],
  ] as const)(
    "recognizes a cut-off %s header and reports it as truncated",
    async (format, cut) => {
      expect(
        recognizeArtifactFormat({ prefix: cut, fileSize: cut.length }),
      ).toMatchObject({ state: "recognized", format });
      await expect(read(format, cut)).rejects.toMatchObject({
        parseFailure: { kind: "truncated", format },
      });
    },
  );
});

describe("Ogg packet boundaries", () => {
  it("locates the unsupported version after all OpusHead lacing entries", async () => {
    const packet = opusHeadPacket(255, 255, [1, 0, ...Buffer.alloc(255)]);
    packet[8] = 16;
    const page = oggPage(0, 0n, packet, 2, {
      segmentSizes: [255, packet.length - 255],
    });
    await expect(read("ogg-opus", page)).rejects.toMatchObject({
      parseFailure: {
        kind: "malformed",
        format: "ogg-opus",
        offset: page.indexOf("OpusHead") + 8,
      },
    });
  });

  it("does not read OpusHead fields from the next packet on the page", async () => {
    const fields = opusHeadPacket().subarray(8);
    const page = oggPage(
      0,
      0n,
      Buffer.concat([Buffer.from("OpusHead", "latin1"), fields]),
      2,
      { segmentSizes: [8, fields.length] },
    );
    const bytes = Buffer.concat([
      page,
      oggPage(1, 0n, opusTagsPacket(Buffer.from("enc")), 0),
    ]);
    expect(
      recognizeArtifactFormat({ prefix: bytes, fileSize: bytes.length }),
    ).toMatchObject({ state: "recognized", format: "ogg-opus" });
    await expect(read("ogg-opus", bytes)).rejects.toMatchObject({
      parseFailure: { kind: "malformed", format: "ogg-opus", offset: 0 },
    });
  });

  it("does not read the OpusTags vendor from the next packet on the page", async () => {
    const short = opusTagsPacket(Buffer.from("enc!")).subarray(0, 12);
    const other = Buffer.from("enc!\0\0\0\0", "latin1");
    const bytes = Buffer.concat([
      oggPage(0, 0n, opusHeadPacket(), 2),
      oggPage(1, 0n, Buffer.concat([short, other]), 0, {
        segmentSizes: [short.length, other.length],
      }),
    ]);
    const result = await read("ogg-opus", bytes);
    expect(result.metadata).toMatchObject({
      vendor: null,
      extent_check: "truncated",
    });
    const limitations = result.coverage[0]?.limitations ?? [];
    expect(limitations).toContain(
      `The OpusTags packet ends at offset ${String(bytes.length - other.length)} before its vendor string; later bytes were not classified as audio.`,
    );
    expect(
      limitations.some((line) => line.includes("also starts another packet")),
    ).toBe(true);
  });
});
