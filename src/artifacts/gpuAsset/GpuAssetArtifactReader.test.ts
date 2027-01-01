import {
  entryRegions,
  readArtifactEntries,
} from "../../../tests/fixtures/artifactEntries.js";
import { recognitionInput } from "../../../tests/fixtures/artifactFormatRecognition.js";

import { describe, expect, it } from "vitest";

import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../../application/BinaryTargetResolver.js";
import { inventoryArtifact } from "../../../tests/fixtures/artifactInventory.js";
import { recognizeArtifactFormat } from "../../domain/artifactFormatRecognition.js";
import {
  GpuAssetArtifactReader,
  type GpuAssetFormat,
} from "./GpuAssetArtifactReader.js";
import {
  ddsBc7Fixture,
  ddsDx10Fixture,
  GLB_IMAGE,
  glbFixture,
  glbWithJson,
  ktx2Fixture,
  ktxFixture,
  ktxPalettedFixture,
} from "./gpuAsset.fixture.js";

const write = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-gpu-asset-", name, bytes);

const read = async (format: GpuAssetFormat, bytes: Buffer) => {
  const reader = new GpuAssetArtifactReader(
    await write(`asset.${format}`, bytes),
    format,
  );
  return readArtifactEntries(reader);
};

describe("GPU asset recognition", () => {
  it.each([
    ["dds", ddsBc7Fixture()],
    ["glb", glbFixture()],
    ["ktx", ktxFixture()],
    ["ktx2", ktx2Fixture()],
  ] as const)("recognizes %s from its leading bytes", (format, bytes) => {
    expect(recognizeArtifactFormat(recognitionInput(bytes))).toMatchObject({
      state: "recognized",
      format,
    });
  });

  it("does not claim a DDS magic without a 124-byte header", () => {
    const bytes = ddsBc7Fixture();
    bytes.writeUInt32LE(100, 4);
    expect(recognizeArtifactFormat(recognitionInput(bytes))?.format).not.toBe(
      "dds",
    );
  });

  it("claims a magic-only GLB header and resolves the file as GLB", async () => {
    const bytes = Buffer.from("glTF", "latin1");
    expect(recognizeArtifactFormat(recognitionInput(bytes))).toMatchObject({
      state: "recognized",
      format: "glb",
    });
    const path = await write("magic-only.bin", bytes);
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { format: "glb" },
    });
  });

  it.each([
    ["ktx", ktxFixture(), 64],
    ["ktx2", ktx2Fixture(), 80],
  ] as const)(
    "recognizes %s from the version bytes when the identifier is cut",
    async (format, full, requiredBytes) => {
      for (const length of [6, 8, 11]) {
        const bytes = full.subarray(0, length);
        expect(recognizeArtifactFormat(recognitionInput(bytes))).toMatchObject({
          state: "recognized",
          format,
        });
        const path = await write(`cut-${format}-${String(length)}.bin`, bytes);
        expect(await parseBinaryTarget(path)).toMatchObject({
          ok: true,
          value: { format },
        });
        await expect(inventoryArtifact(path)).rejects.toMatchObject({
          reason: "truncated",
          parseFailure: {
            kind: "truncated",
            format,
            offset: 0,
            extent: { availableBytes: length, requiredBytes },
          },
        });
      }
    },
  );

  it.each([
    ["ktx", ktxFixture()],
    ["ktx2", ktx2Fixture()],
  ] as const)(
    "requires observed identifier bytes to match before claiming %s",
    (format, full) => {
      const badVersion = Buffer.from(full.subarray(0, 6));
      badVersion[5] = 0x58;
      const badSuffix = Buffer.from(full.subarray(0, 12));
      badSuffix[6] = 0x58;
      for (const input of [
        recognitionInput(full.subarray(0, 5)),
        recognitionInput(badVersion),
        recognitionInput(badSuffix.subarray(0, 7)),
        recognitionInput(badSuffix),
        { prefix: full.subarray(0, 6), fileSize: full.length },
      ])
        expect(recognizeArtifactFormat(input)?.format).not.toBe(format);
    },
  );
});

describe("GPU asset header truncation", () => {
  it("reports a magic-only GLB header as truncated", async () => {
    await expect(
      read("glb", Buffer.from("glTF", "latin1")),
    ).rejects.toMatchObject({
      parseFailure: {
        kind: "truncated",
        format: "glb",
        offset: 0,
        extent: { availableBytes: 4, requiredBytes: 12 },
      },
    });
  });

  it.each([
    ["dds", 127, 128, 4, ddsBc7Fixture(0)],
    ["dds", 147, 148, 128, ddsBc7Fixture(0)],
    ["ktx", 63, 64, 0, ktxFixture()],
    ["ktx2", 79, 80, 0, ktx2Fixture()],
    ["ktx2", 103, 104, 80, ktx2Fixture()],
    ["glb", 11, 12, 0, glbFixture()],
  ] as const)(
    "reports %s cut off at byte %i",
    async (format, availableBytes, requiredBytes, offset, bytes) => {
      await expect(
        read(format, bytes.subarray(0, availableBytes)),
      ).rejects.toMatchObject({
        parseFailure: {
          kind: "truncated",
          format,
          offset,
          extent: { availableBytes, requiredBytes },
        },
      });
    },
  );
});

describe("DDS headers", () => {
  it.each([
    ["BC4S", 8],
    ["BC5S", 16],
  ] as const)(
    "checks the payload extent for legacy %s blocks",
    async (fourCc, blockBytes) => {
      const header = ddsBc7Fixture(0).subarray(0, 128);
      header.write(fourCc, 84, "latin1");
      header.writeUInt32LE(4, 12);
      header.writeUInt32LE(4, 16);
      header.writeUInt32LE(blockBytes, 20);
      for (const [difference, expectedExtent] of [
        [0, "consistent"],
        [-1, "truncated"],
        [1, "trailing-bytes"],
      ] as const) {
        const payload = Buffer.alloc(blockBytes + difference, 0x55);
        const result = await read("dds", Buffer.concat([header, payload]));
        expect(result.metadata).toMatchObject({
          four_cc: fourCc,
          expected_payload_bytes: blockBytes,
          payload_bytes: payload.length,
          extent_check: expectedExtent,
        });
        expect(result.contents.get("payload.bin")?.equals(payload)).toBe(true);
      }
    },
  );

  it.each([
    [1, 16],
    [4, 16],
    [5, 12],
    [8, 12],
    [9, 8],
    [22, 8],
    [23, 4],
    [36, 4],
    [47, 4],
    [67, 4],
    [87, 4],
    [93, 4],
    [48, 2],
    [59, 2],
    [85, 2],
    [86, 2],
    [115, 2],
    [191, 2],
    [60, 1],
    [62, 1],
    [65, 1],
  ] as const)(
    "checks the payload extent of DXGI format %i at %i bytes per texel",
    async (dxgiFormat, texelBytes) => {
      const header = ddsDx10Fixture(dxgiFormat, 0);
      header.writeUInt32LE(4, 12);
      header.writeUInt32LE(4, 16);
      const expected = 16 * texelBytes;
      for (const [difference, extent] of [
        [0, "consistent"],
        [-1, "truncated"],
        [1, "trailing-bytes"],
      ] as const) {
        const payload = Buffer.alloc(expected + difference, 0x55);
        const result = await read("dds", Buffer.concat([header, payload]));
        expect(result.metadata).toMatchObject({
          dx10: { dxgi_format: dxgiFormat },
          expected_payload_bytes: expected,
          payload_bytes: payload.length,
          extent_check: extent,
        });
        expect(result.coverage[0]?.status).toBe(
          difference === 0 ? "complete" : "unknown",
        );
      }
    },
  );

  it.each([
    { dxgiFormat: 66, width: 9, pitch: 2, mips: 2, layers: 2, expected: 14 },
    { dxgiFormat: 68, width: 6, pitch: 12, mips: 2, layers: 1, expected: 44 },
    { dxgiFormat: 69, width: 6, pitch: 12, mips: 2, layers: 1, expected: 44 },
    { dxgiFormat: 100, width: 3, pitch: 12, mips: 1, layers: 1, expected: 36 },
    { dxgiFormat: 101, width: 3, pitch: 12, mips: 1, layers: 2, expected: 72 },
    { dxgiFormat: 102, width: 3, pitch: 24, mips: 1, layers: 2, expected: 144 },
    {
      dxgiFormat: 103,
      width: 6,
      height: 4,
      pitch: 6,
      layers: 2,
      expected: 72,
    },
    {
      dxgiFormat: 104,
      width: 6,
      height: 4,
      pitch: 12,
      layers: 1,
      expected: 72,
    },
    {
      dxgiFormat: 105,
      width: 6,
      height: 4,
      pitch: 12,
      layers: 2,
      expected: 144,
    },
    { dxgiFormat: 107, width: 6, pitch: 12, mips: 1, layers: 1, expected: 36 },
    { dxgiFormat: 108, width: 6, pitch: 24, mips: 1, layers: 1, expected: 72 },
    { dxgiFormat: 109, width: 6, pitch: 24, mips: 1, layers: 1, expected: 72 },
  ])(
    "sizes DXGI format $dxgiFormat by row, mip and layer",
    async ({ dxgiFormat, expected, ...layout }) => {
      for (const [delta, extent] of [
        [-1, "truncated"],
        [0, "consistent"],
        [1, "trailing-bytes"],
      ] as const) {
        const bytes = ddsDx10Fixture(dxgiFormat, expected + delta, {
          height: 3,
          ...layout,
        });
        const result = await read("dds", bytes);
        expect(result.metadata).toMatchObject({
          dx10: { dxgi_format: dxgiFormat, array_size: layout.layers },
          expected_payload_bytes: expected,
          payload_bytes: expected + delta,
          extent_check: extent,
        });
        expect(result.coverage[0]?.status).toBe(
          delta === 0 ? "complete" : "unknown",
        );
        expect(
          result.contents.get("payload.bin")?.equals(bytes.subarray(148)),
        ).toBe(true);
      }
    },
  );

  it.each(["RGBG", "GRGB", "UYVY", "YUY2"])(
    "rounds up odd-width legacy packed %s rows",
    async (fourCc) => {
      const bytes = ddsDx10Fixture(68, 23, { width: 3, height: 3, pitch: 8 });
      const header = bytes.subarray(0, 128);
      header.write(fourCc, 84, "latin1");
      const payload = bytes.subarray(148);
      const result = await read("dds", Buffer.concat([header, payload]));
      expect(result.metadata).toMatchObject({
        four_cc: fourCc,
        dx10: null,
        expected_payload_bytes: 24,
        payload_bytes: 23,
        extent_check: "truncated",
      });
      expect(result.contents.get("payload.bin")?.equals(payload)).toBe(true);
    },
  );

  it.each([
    [116, 16],
    [117, 2],
  ] as const)(
    "checks the payload extent of legacy D3DFORMAT %i at %i bytes per texel",
    async (d3dFormat, texelBytes) => {
      const header = ddsBc7Fixture(0).subarray(0, 128);
      header.writeUInt32LE(d3dFormat, 84);
      header.writeUInt32LE(2, 12);
      header.writeUInt32LE(3, 16);
      header.writeUInt32LE(2, 28);
      const expected = (3 * 2 + 1) * texelBytes;
      await Promise.all(
        (
          [
            [0, "consistent"],
            [-1, "truncated"],
            [1, "trailing-bytes"],
          ] as const
        ).map(async ([difference, extent]) => {
          const payload = Buffer.alloc(expected + difference, 0x55);
          const result = await read("dds", Buffer.concat([header, payload]));
          expect(result.metadata).toMatchObject({
            dx10: null,
            expected_payload_bytes: expected,
            payload_bytes: payload.length,
            extent_check: extent,
          });
          expect(result.coverage[0]?.status).toBe(
            difference === 0 ? "complete" : "unknown",
          );
        }),
      );
    },
  );

  it.each([
    [36, 0],
    [36, 24],
    [36, 48],
    [110, 24],
    [111, 24],
    [112, 24],
    [113, 24],
    [114, 24],
    [115, 24],
  ] as const)(
    "keeps numeric FourCC %i unresolved with %i payload bytes",
    async (fourCc, payloadBytes) => {
      const header = ddsBc7Fixture(0).subarray(0, 128);
      header.writeUInt32LE(fourCc, 84);
      header.writeUInt32LE(2, 12);
      header.writeUInt32LE(3, 16);
      header.writeUInt32LE(1, 28);
      const payload = Buffer.alloc(payloadBytes, 0x55);
      const result = await read("dds", Buffer.concat([header, payload]));
      expect(result.metadata).toMatchObject({
        four_cc: String.fromCharCode(fourCc, 0, 0, 0),
        dx10: null,
        expected_payload_bytes: null,
        payload_bytes: payloadBytes,
        extent_check: payloadBytes === 0 ? "truncated" : "consistent",
      });
      expect(result.coverage[0]).toMatchObject({
        status: "unknown",
        limitations: expect.arrayContaining([
          expect.stringContaining("D3DFORMAT or DXGI_FORMAT"),
        ]),
      });
      expect(result.contents.get("payload.bin")).toEqual(
        payloadBytes === 0 ? undefined : payload,
      );
    },
  );

  it("does not derive a payload size for an unlisted numeric FourCC", async () => {
    const header = ddsBc7Fixture(0).subarray(0, 128);
    header.writeUInt32LE(118, 84);
    const result = await read("dds", Buffer.concat([header, Buffer.alloc(5)]));
    expect(result.metadata).toMatchObject({
      expected_payload_bytes: null,
      extent_check: "consistent",
    });
  });

  it.each([
    { dxgiFormat: 66, width: 9, pitch: 4, payload: 12 },
    { dxgiFormat: 100, width: 3, pitch: 16, payload: 48 },
    { dxgiFormat: 103, width: 6, height: 4, pitch: 8, payload: 48 },
    { dxgiFormat: 104, width: 6, height: 4, pitch: 16, payload: 96 },
    { dxgiFormat: 108, width: 6, pitch: 32, payload: 96 },
  ])(
    "leaves a padded pitch for DXGI format $dxgiFormat unresolved",
    async ({ dxgiFormat, payload, ...layout }) => {
      const bytes = ddsDx10Fixture(dxgiFormat, payload, {
        height: 3,
        ...layout,
      });
      const result = await read("dds", bytes);
      expect(result.metadata).toMatchObject({
        expected_payload_bytes: null,
        payload_bytes: payload,
        extent_check: "consistent",
      });
      expect(result.coverage[0]?.limitations).toContain(
        "The DDS rows are padded to a declared pitch; the payload size was not derived.",
      );
    },
  );

  it.each([
    [106, 17, "consistent"],
    [114, 17, "consistent"],
    [106, 0, "truncated"],
  ] as const)(
    "does not derive a payload size for DXGI format %i with %i payload bytes",
    async (dxgiFormat, payloadBytes, extent) => {
      const bytes = ddsDx10Fixture(dxgiFormat, payloadBytes);
      expect((await read("dds", bytes)).metadata).toMatchObject({
        expected_payload_bytes: null,
        payload_bytes: payloadBytes,
        extent_check: extent,
      });
    },
  );

  it.each([
    { format: 103, name: "NV12", bytes: 1 },
    { format: 104, name: "P010", bytes: 2 },
    { format: 105, name: "P016", bytes: 2 },
  ])(
    "requires the chroma rows in every $name array layer without a pitch",
    async ({ format, name, bytes }) => {
      const width = 10,
        height = 6,
        layers = 3;
      const row = width * bytes;
      const luma = row * height;
      const chroma = row * (height / 2);
      const expected = layers * (luma + chroma);
      for (const payload of [expected - chroma, expected, expected + chroma]) {
        const image = ddsDx10Fixture(format, payload, {
          width,
          height,
          layers,
        });
        const result = await read("dds", image);
        expect(result.metadata).toMatchObject({
          dx10: { dxgi_format_name: name, array_size: layers },
          expected_payload_bytes: expected,
          payload_bytes: payload,
          extent_check:
            payload === expected
              ? "consistent"
              : payload < expected
                ? "truncated"
                : "trailing-bytes",
        });
        expect(result.coverage[0]?.status).toBe(
          payload === expected ? "complete" : "unknown",
        );
      }
    },
  );

  it.each([100, 101, 102, 103, 104, 105])(
    "does not size invalid volume arrays for DXGI format %i",
    async (format) => {
      const image = ddsDx10Fixture(format, 16, {
        width: 4,
        height: 4,
        layers: 2,
      });
      image.writeUInt32LE(4, 132);
      const result = await read("dds", image);
      expect(result.metadata).toMatchObject({
        dx10: { array_size: 2, resource_dimension: 4 },
        expected_payload_bytes: null,
      });
      expect(result.coverage[0]?.status).toBe("unknown");
      expect(result.coverage[0]?.limitations).toContainEqual(
        expect.stringContaining("arraySize"),
      );
    },
  );
  it.each([0, 24])(
    "reports a missing NV12 chroma plane with %i stored bytes and no pitch",
    async (stored) => {
      const bytes = ddsDx10Fixture(103, stored, { width: 6, height: 4 });
      const result = await read("dds", bytes);
      expect(result.metadata).toMatchObject({
        dx10: { dxgi_format_name: "NV12" },
        expected_payload_bytes: 36,
        payload_bytes: stored,
        extent_check: "truncated",
      });
      expect(result.coverage[0]?.status).toBe("unknown");
      expect(result.contents.has("payload.bin")).toBe(stored > 0);
    },
  );

  it.each([
    { width: 5, height: 4, mips: 1 },
    { width: 6, height: 3, mips: 1 },
    { width: 6, height: 4, mips: 2 },
  ])("leaves unsupported NV12 geometry %j unresolved", async (layout) => {
    const result = await read("dds", ddsDx10Fixture(103, 17, layout));
    expect(result.metadata).toMatchObject({
      expected_payload_bytes: null,
      extent_check: "consistent",
    });
  });

  it.each([
    { field: "resource_dimension", offset: 132, value: 4 },
    { field: "misc_flag", offset: 136, value: 0x4 },
    { field: "array_size", offset: 140, value: 0 },
  ])(
    "leaves the NV12 payload size unresolved with $field set to $value",
    async ({ field, offset, value }) => {
      const bytes = ddsDx10Fixture(103, 24, { width: 6, height: 4 });
      bytes.writeUInt32LE(value, offset);
      const result = await read("dds", bytes);
      expect(result.metadata).toMatchObject({
        dx10: { [field]: value },
        expected_payload_bytes: null,
        extent_check: "consistent",
      });
    },
  );

  it("reports DX10 facts and a payload matching the derived size", async () => {
    const result = await read("dds", ddsBc7Fixture());
    expect(result.metadata).toMatchObject({
      kind: "dds",
      width: 256,
      height: 256,
      mip_map_count: 1,
      four_cc: "DX10",
      dx10: {
        dxgi_format: 98,
        dxgi_format_name: "BC7_UNORM",
        resource_dimension: 3,
        array_size: 1,
      },
      payload_offset: 148,
      payload_bytes: 65_536,
      expected_payload_bytes: 65_536,
      extent_check: "consistent",
    });
    expect(entryRegions(result.entries)).toEqual([
      { path: "payload.bin", byteOffset: 148, declaredSize: 65_536 },
    ]);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("reports a truncated payload as a size mismatch, not a refusal", async () => {
    const result = await read("dds", ddsBc7Fixture(1000));
    expect(result.metadata).toMatchObject({
      payload_bytes: 1000,
      expected_payload_bytes: 65_536,
      extent_check: "truncated",
    });
    expect(result.coverage[0]).toEqual({
      status: "unknown",
      limitations: [
        "DDS payload holds 1000 byte(s) but its declared dimensions, mips and format need 65536; the file is truncated.",
      ],
    });
  });

  it("refuses a pixel-format block of the wrong size as malformed DDS", async () => {
    const bytes = ddsBc7Fixture();
    bytes.writeUInt32LE(31, 76);
    await expect(read("dds", bytes)).rejects.toMatchObject({
      parseFailure: { kind: "malformed", format: "dds", offset: 76 },
    });
  });
});

describe("GLB headers", () => {
  it("lists JSON and BIN chunks, counts and the embedded image", async () => {
    const result = await read("glb", glbFixture());
    expect(result.metadata).toMatchObject({
      kind: "glb",
      version: 2,
      asset_version: "2.0",
      asset_generator: "rea fixture",
      counts: {
        accessors: 1,
        buffers: 1,
        bufferViews: 2,
        images: 1,
        meshes: 1,
        extensionsUsed: 1,
      },
      extensions_used: ["KHR_materials_unlit"],
      json_status: "parsed",
      extent_check: "consistent",
    });
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "chunks/0.json",
      "chunks/1.bin",
      "images/0.png",
    ]);
    expect(result.contents.get("images/0.png")).toEqual(GLB_IMAGE);
  });

  it("reports a declared length past the file as truncated", async () => {
    const whole = glbFixture();
    const result = await read("glb", whole.subarray(0, whole.length - 4));
    expect(result.metadata?.extent_check).toBe("truncated");
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "chunks/0.json",
    ]);
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it("refuses a GLB whose first chunk is not JSON", async () => {
    const bytes = glbFixture();
    bytes.write("JSOX", 16, "latin1");
    await expect(read("glb", bytes)).rejects.toMatchObject({
      parseFailure: { kind: "malformed", format: "glb", offset: 12 },
    });
  });
});

describe("declared-extent edge cases", () => {
  const rgbDds = (pitch: number, mips = 1): Buffer => {
    const bytes = ddsBc7Fixture(0).subarray(0, 128);
    bytes.writeUInt32LE(0x1 | 0x2 | 0x4 | 0x8 | 0x1000, 8);
    bytes.writeUInt32LE(2, 12);
    bytes.writeUInt32LE(1, 16);
    bytes.writeUInt32LE(pitch, 20);
    bytes.writeUInt32LE(mips, 28);
    bytes.writeUInt32LE(0x40, 80);
    bytes.writeUInt32LE(0, 84);
    bytes.writeUInt32LE(24, 88);
    return Buffer.concat([bytes, Buffer.alloc(pitch * 2)]);
  };

  it("does not derive a DDS size when rows are padded to a declared pitch", async () => {
    const result = await read("dds", rgbDds(4));
    expect(result.metadata).toMatchObject({
      payload_bytes: 8,
      expected_payload_bytes: null,
      extent_check: "consistent",
    });
    expect(result.coverage[0]?.limitations).toEqual([
      "The DDS rows are padded to a declared pitch; the payload size was not derived.",
    ]);
  });

  it("derives an unpadded DDS row size from its bit count", async () => {
    const result = await read("dds", rgbDds(3));
    expect(result.metadata).toMatchObject({
      payload_bytes: 6,
      expected_payload_bytes: 6,
      extent_check: "consistent",
    });
  });

  it("leaves the size unknown when a DDS declares more than 32 mip levels", async () => {
    const result = await read("dds", rgbDds(3, 40));
    expect(result.metadata).toMatchObject({
      mip_map_count: 40,
      expected_payload_bytes: null,
    });
  });

  it("refuses a GLB whose chunks stop short of its declared length", async () => {
    const bytes = glbFixture();
    const padded = Buffer.concat([bytes, Buffer.alloc(4)]);
    padded.writeUInt32LE(bytes.length + 4, 8);
    await expect(read("glb", padded)).rejects.toMatchObject({
      parseFailure: { kind: "malformed", format: "glb" },
    });
  });

  it("stops listing GLB chunks at the chunk allowance with unknown coverage", async () => {
    const bytes = glbFixture();
    const empty = Buffer.alloc(8);
    empty.writeUInt32LE(0x12345678, 4);
    const flooded = Buffer.concat([
      bytes,
      ...Array.from({ length: 1100 }, () => empty),
    ]);
    flooded.writeUInt32LE(flooded.length, 8);
    const result = await read("glb", flooded);
    expect(result.entries).toHaveLength(1024 + 1);
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations[0]).toMatch(
      /^The GLB has more than 1024 chunks; chunks from offset \d+ were not listed\.$/u,
    );
  });

  it("counts images in URI-backed buffers or named by URI as external, not missing", async () => {
    const result = await read("glb", glbFixture({ external: true }));
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "chunks/0.json",
      "chunks/1.bin",
      "images/0.png",
    ]);
    expect(result.metadata).toMatchObject({
      counts: { images: 3, buffers: 2 },
      external_images: 2,
    });
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it.each([
    ["a buffer whose uri is null", '"uri":"textures.bin"', '"uri":null'],
    ["an image with neither uri nor bufferView", '{"uri":"albedo.png"}', "{}"],
  ])(
    "keeps coverage unknown for %s instead of counting it external",
    async (_case, from, to) => {
      const text = glbFixture({ external: true }).toString("latin1");
      const edited = Buffer.from(
        text.replace(from, to.padEnd(from.length, " ")),
        "latin1",
      );
      const result = await read("glb", edited);
      expect(result.metadata).toMatchObject({ external_images: 1 });
      expect(result.coverage[0]?.status).toBe("unknown");
    },
  );

  it("keeps the GLB chunk and contained image when BIN exceeds alignment padding", async () => {
    const bin = Buffer.concat([GLB_IMAGE, Buffer.alloc(4)]);
    const json = JSON.stringify({
      asset: { version: "2.0" },
      buffers: [{ byteLength: GLB_IMAGE.length }],
      bufferViews: [{ buffer: 0, byteLength: GLB_IMAGE.length }],
      images: [{ bufferView: 0, mimeType: "image/png" }],
    });
    const result = await read("glb", glbWithJson(json, bin));
    expect(result.metadata).toMatchObject({ extent_check: "consistent" });
    expect(result.contents.get("chunks/1.bin")?.equals(bin)).toBe(true);
    expect(result.contents.get("images/0.png")?.equals(GLB_IMAGE)).toBe(true);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [expect.stringContaining("4 bytes beyond buffers[0]")],
      },
    ]);
  });

  it("omits GLB images with competing sources while preserving unambiguous siblings", async () => {
    const embedded = { bufferView: 0, mimeType: "image/png" };
    const json = JSON.stringify({
      asset: { version: "2.0" },
      buffers: [{ byteLength: GLB_IMAGE.length }],
      bufferViews: [{ buffer: 0, byteLength: GLB_IMAGE.length }],
      images: [
        { ...embedded, uri: "other.png" },
        { ...embedded, uri: "data:image/png;base64,AA==" },
        embedded,
        { uri: "external.png" },
      ],
    });
    const result = await read("glb", glbWithJson(json));
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "chunks/0.json",
      "chunks/1.bin",
      "images/2.png",
    ]);
    expect(result.contents.get("images/2.png")).toEqual(GLB_IMAGE);
    expect(result.metadata).toMatchObject({
      counts: { images: 4 },
      external_images: 1,
    });
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "2 GLB image(s) declare both uri and bufferView. Their sources are ambiguous and were not listed.",
        ],
      },
    ]);
  });

  it("keeps coverage unknown when a GLB image does not resolve", async () => {
    const bytes = glbFixture();
    const at = bytes.indexOf('"bufferView":1');
    bytes.write('"bufferView":7', at, "latin1");
    const result = await read("glb", bytes);
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "chunks/0.json",
      "chunks/1.bin",
    ]);
    expect(result.coverage[0]).toEqual({
      status: "unknown",
      limitations: [
        "1 GLB image(s) name no URI and no bufferView that resolves inside the BIN chunk; they were not listed.",
      ],
    });
  });
});

describe("GLB JSON root and images shape", () => {
  it("reports a non-object GLB JSON root as invalid with unknown coverage", async () => {
    const result = await read("glb", glbWithJson("[]", Buffer.alloc(0)));
    expect(result.metadata).toMatchObject({
      kind: "glb",
      json_status: "invalid",
      counts: {},
      extent_check: "consistent",
    });
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "chunks/0.json",
    ]);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "The GLB JSON chunk is not a readable JSON object; collection counts were not read.",
        ],
      },
    ]);
  });

  it("reports a non-array GLB images member with unknown inventory coverage", async () => {
    const raw = JSON.stringify({
      asset: { version: "2.0" },
      images: { invalid: true },
    });
    const graph = await inventoryArtifact(
      await write("bad-images.glb", glbWithJson(raw, Buffer.alloc(0))),
    );
    expect(graph.coverage.status).toBe("unknown");
    expect(graph.limitations).toContain(
      "The GLB images member is not a JSON array; embedded images were not listed.",
    );
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "glb",
      json_status: "parsed",
      extent_check: "consistent",
    });
  });
});

describe("KTX headers", () => {
  it.each(Array.from({ length: 10 }, (_, index) => 0x8b90 + index))(
    "reads the shared mip block of OES paletted format %i",
    async (internalFormat) => {
      const bytes = ktxPalettedFixture(internalFormat);
      const payload = bytes.subarray(68, 68 + bytes.readUInt32LE(64));
      const result = await read("ktx", bytes);
      expect(result.metadata).toMatchObject({
        gl_internal_format: internalFormat,
        mip_levels: 2,
        levels_read: 1,
        extent_check: "consistent",
      });
      expect(entryRegions(result.entries)).toEqual([
        { path: "levels/0.bin", byteOffset: 68, declaredSize: payload.length },
      ]);
      expect(result.contents.get("levels/0.bin")).toEqual(payload);
      expect(result.coverage).toEqual([
        { status: "complete", limitations: [] },
      ]);
    },
  );

  it("reads a big-endian paletted mip block", async () => {
    const result = await read("ktx", ktxPalettedFixture(0x8b99, false));
    expect(result.metadata).toMatchObject({
      endianness: "big",
      gl_internal_format: 0x8b99,
      mip_levels: 2,
      levels_read: 1,
      extent_check: "consistent",
    });
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("checks the declared mip count even when a paletted KTX stores one block", async () => {
    const bytes = ktxPalettedFixture(0x8b99, false);
    bytes.writeUInt32BE(3, 56);
    const result = await read("ktx", bytes);
    expect(result.coverage[0]).toMatchObject({
      status: "unknown",
      limitations: [expect.stringContaining("at most 2")],
    });
    expect(result.metadata).toMatchObject({
      mip_levels: 3,
      levels_read: 1,
      extent_check: "consistent",
    });
    expect(result.contents.get("levels/0.bin")).toEqual(
      bytes.subarray(68, 68 + bytes.readUInt32BE(64)),
    );
  });

  it("keeps an incomplete paletted mip block truncated", async () => {
    const bytes = ktxPalettedFixture();
    const result = await read("ktx", bytes.subarray(0, bytes.length - 2));
    expect(result.metadata).toMatchObject({
      mip_levels: 2,
      levels_read: 1,
      extent_check: "truncated",
    });
    expect(result.entries).toEqual([]);
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it("reports a paletted header without its imageSize field as truncated", async () => {
    const result = await read("ktx", ktxPalettedFixture().subarray(0, 64));
    expect(result.metadata).toMatchObject({
      mip_levels: 2,
      levels_read: 0,
      extent_check: "truncated",
    });
    expect(result.entries).toEqual([]);
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations).toHaveLength(1);
  });

  it("does not interpret bytes after a paletted mip chain as another mip block", async () => {
    const extra = Buffer.alloc(8, 0x55);
    extra.writeUInt32LE(4, 0);
    const result = await read(
      "ktx",
      Buffer.concat([ktxPalettedFixture(), extra]),
    );
    expect(result.metadata).toMatchObject({
      mip_levels: 2,
      levels_read: 1,
      extent_check: "trailing-bytes",
    });
    expect(result.entries.map(({ path }) => path)).toEqual(["levels/0.bin"]);
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it.each([0x8058, 0x8c43])(
    "reads ordinary two-mip KTX format %i as separate blocks",
    async (internalFormat) => {
      const first = ktxFixture();
      first.writeUInt32LE(internalFormat, 28);
      first.writeUInt32LE(2, 56);
      const second = Buffer.alloc(20, 0x55);
      second.writeUInt32LE(16, 0);
      const result = await read("ktx", Buffer.concat([first, second]));
      expect(result.metadata).toMatchObject({
        gl_internal_format: internalFormat,
        mip_levels: 2,
        levels_read: 2,
        extent_check: "consistent",
      });
      expect(result.contents.get("levels/0.bin")).toEqual(first.subarray(76));
      expect(result.contents.get("levels/1.bin")).toEqual(second.subarray(4));
      expect(result.coverage).toEqual([
        { status: "complete", limitations: [] },
      ]);
    },
  );

  describe.each([
    { format: "ktx", fixture: ktxFixture, at: 36, start: 76 },
    { format: "ktx2", fixture: ktx2Fixture, at: 20, start: 148 },
  ] as const)(
    "single-face $format dimensions",
    ({ format, fixture, at, start }) => {
      it.each([
        [0, 4, 0, "unknown"],
        [4, 0, 4, "unknown"],
        [16, 0, 0, "complete"],
        [4, 2, 2, "complete"],
      ] as const)(
        "keeps the readable level for %i by %i by %i",
        async (width, height, depth, status) => {
          const bytes = fixture();
          bytes.writeUInt32LE(width, at);
          bytes.writeUInt32LE(height, at + 4);
          bytes.writeUInt32LE(depth, at + 8);
          const result = await read(format, bytes);
          expect(result.coverage[0]).toMatchObject({
            status,
            limitations:
              status === "complete" ? [] : [expect.stringContaining("pixel")],
          });
          expect(result.metadata).toMatchObject({
            pixel_width: width,
            pixel_height: height,
            pixel_depth: depth,
            extent_check: "consistent",
          });
          expect(result.contents.get("levels/0.bin")).toEqual(
            bytes.subarray(start),
          );
        },
      );
    },
  );

  it.each([
    { format: "ktx", fixture: ktxFixture, at: 52, start: 76, faces: 2 },
    { format: "ktx2", fixture: ktx2Fixture, at: 36, start: 148, faces: 0 },
  ] as const)(
    "keeps the stored $format level with an invalid face count",
    async ({ format, fixture, at, start, faces }) => {
      const bytes = fixture();
      bytes.writeUInt32LE(faces, at);
      const result = await read(format, bytes);
      expect(result.coverage[0]).toMatchObject({
        status: "unknown",
        limitations: [expect.stringContaining("face count")],
      });
      expect(result.metadata).toMatchObject({
        [format === "ktx" ? "faces" : "face_count"]: faces,
        extent_check: "consistent",
      });
      expect(
        result.contents.get("levels/0.bin")?.equals(bytes.subarray(start)),
      ).toBe(true);
    },
  );

  it("keeps six complete KTX faces together and flags an invalid cube depth", async () => {
    const base = ktxFixture();
    base.writeUInt32LE(6, 52);
    const level = Buffer.concat(
      Array.from({ length: 6 }, () => base.subarray(76)),
    );
    const bytes = Buffer.concat([base.subarray(0, 76), level]);
    const cube = await read("ktx", bytes);
    expect(cube.coverage[0]?.status).toBe("complete");
    expect(cube.contents.get("levels/0.bin")?.equals(level)).toBe(true);
    bytes.writeUInt32LE(1, 44);
    const volume = await read("ktx", bytes);
    expect(volume.coverage[0]?.status).toBe("unknown");
    expect(volume.contents.get("levels/0.bin")?.equals(level)).toBe(true);
  });

  it("keeps KTX2 cube array levels while reporting non-square faces", async () => {
    const bytes = ktx2Fixture();
    bytes.writeUInt32LE(2, 32);
    bytes.writeUInt32LE(6, 36);
    bytes.writeBigUInt64LE(768n, 96);
    expect((await read("ktx2", bytes)).coverage[0]?.status).toBe("complete");
    bytes.writeUInt32LE(2, 24);
    const result = await read("ktx2", bytes);
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(
      result.contents.get("levels/0.bin")?.equals(bytes.subarray(148)),
    ).toBe(true);
  });

  it("keeps the readable level of a paletted KTX declaring six faces", async () => {
    const bytes = ktxPalettedFixture(0x8b91, false);
    bytes.writeUInt32BE(6, 52);
    const result = await read("ktx", bytes);
    expect(result.contents.get("levels/0.bin")).toEqual(
      bytes.subarray(68, 68 + bytes.readUInt32BE(64)),
    );
    expect(result.coverage[0]).toMatchObject({
      status: "unknown",
      limitations: [expect.stringContaining("paletted")],
    });
    expect(result.metadata).toMatchObject({
      array_elements: 0,
      faces: 6,
      levels_read: 1,
      extent_check: "consistent",
    });
  });

  it("reads KTX 1.1 fields, key/value data and mip levels", async () => {
    const result = await read("ktx", ktxFixture());
    expect(result.metadata).toMatchObject({
      kind: "ktx",
      endianness: "little",
      gl_internal_format: 0x8058,
      pixel_width: 4,
      pixel_height: 4,
      faces: 1,
      mip_levels: 1,
      key_value_bytes: 8,
      levels_read: 1,
      extent_check: "consistent",
    });
    expect(entryRegions(result.entries)).toEqual([
      { path: "key-value-data.bin", byteOffset: 64, declaredSize: 8 },
      { path: "levels/0.bin", byteOffset: 76, declaredSize: 64 },
    ]);
  });

  it("reports a KTX cut inside its last mip level as truncated", async () => {
    const result = await read("ktx", ktxFixture().subarray(0, 100));
    expect(result.metadata?.extent_check).toBe("truncated");
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "key-value-data.bin",
    ]);
  });

  it("refuses an unknown endianness marker as malformed KTX", async () => {
    const bytes = ktxFixture();
    bytes.writeUInt32LE(0x11223344, 12);
    await expect(read("ktx", bytes)).rejects.toMatchObject({
      parseFailure: { kind: "malformed", format: "ktx", offset: 12 },
    });
  });

  it.each([
    ["BC1", 131, { scheme: 2, height: 0, levels: 1 }, "pixel height"],
    ["BC7", 145, { scheme: 3, height: 4, levels: 0 }, "level count"],
    ["ETC2", 147, { scheme: 2, height: 0, levels: 1 }, "pixel height"],
    ["ASTC 12x12", 184, { scheme: 2, height: 4, levels: 0 }, "level count"],
    ["PVRTC", 1000054007, { scheme: 2, height: 0, levels: 1 }, "pixel height"],
    [
      "ASTC SFLOAT",
      1000066000,
      { scheme: 2, height: 4, levels: 0 },
      "level count",
    ],
    [
      "ASTC 3x3x3",
      1000288000,
      { scheme: 2, height: 4, levels: 1 },
      "pixel depth",
    ],
    ["BasisLZ", 0, { scheme: 1, height: 4, levels: 0 }, "level count"],
  ] as const)(
    "keeps readable KTX2 bytes when %s declares a zero dimension or level count",
    async (_name, format, { scheme, height, levels }, reason) => {
      const bytes = ktx2Fixture();
      bytes.writeUInt32LE(format, 12);
      bytes.writeUInt32LE(height, 24);
      bytes.writeUInt32LE(levels, 40);
      bytes.writeUInt32LE(scheme, 44);
      if (scheme === 1) bytes.writeBigUInt64LE(0n, 96);
      const result = await read("ktx2", bytes);
      expect(result.coverage).toEqual([
        { status: "unknown", limitations: [expect.stringContaining(reason)] },
      ]);
      expect(result.metadata).toMatchObject({
        pixel_height: height,
        pixel_depth: 0,
        level_count: levels,
        extent_check: "consistent",
      });
      expect(result.contents.get("levels/0.bin")).toEqual(bytes.subarray(148));
    },
  );

  const uastcDfd = () =>
    Buffer.from(
      "2c0000000000000002002800a601010003030000100000000000000000007f030000000000000000ffffffff",
      "hex",
    );

  it.each([
    { scheme: 0, height: 0, levels: 1, reason: "pixel height" },
    { scheme: 2, height: 4, levels: 0, reason: "level count" },
    { scheme: 2, height: 0, levels: 1, reason: "pixel height", planeBytes: 0 },
  ])(
    "checks UASTC $reason with KTX2 supercompression scheme $scheme",
    async ({ scheme, height, levels, reason, planeBytes }) => {
      const base = ktx2Fixture();
      const dfd = uastcDfd();
      dfd[20] = planeBytes ?? 16;
      const level = base.subarray(148);
      const bytes = Buffer.concat([
        base.subarray(0, 104),
        dfd,
        Buffer.alloc(scheme === 0 ? 12 : 0),
        level,
      ]);
      bytes.writeUInt32LE(0, 12);
      bytes.writeUInt32LE(height, 24);
      bytes.writeUInt32LE(levels, 40);
      bytes.writeUInt32LE(scheme, 44);
      bytes.writeBigUInt64LE(BigInt(bytes.length - level.length), 80);
      const result = await read("ktx2", bytes);
      expect(result.coverage).toEqual([
        { status: "unknown", limitations: [expect.stringContaining(reason)] },
      ]);
      expect(result.metadata).toMatchObject({
        extent_check: "consistent",
        pixel_height: height,
        level_count: levels,
      });
      expect(result.contents.get("dfd.bin")).toEqual(dfd);
      expect(result.contents.get("levels/0.bin")).toEqual(level);
    },
  );

  it.each([
    ["a different color model", 12, 1],
    ["a non-Khronos descriptor", 4, 1],
    ["a basic block past the DFD", 10, 56],
  ] as const)("does not infer UASTC from %s", async (_name, at, value) => {
    const bytes = ktx2Fixture();
    const dfd = uastcDfd();
    dfd[at] = value;
    dfd.copy(bytes, 104);
    bytes.writeUInt32LE(0, 12);
    bytes.writeUInt32LE(0, 24);
    bytes.writeUInt32LE(0, 40);
    const result = await read("ktx2", bytes);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("allows a 1D RGBA KTX2 to request mip generation under Zstandard", async () => {
    const bytes = ktx2Fixture();
    bytes.writeUInt32LE(0, 24);
    bytes.writeUInt32LE(0, 40);
    const result = await read("ktx2", bytes);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(result.metadata).toMatchObject({ level_count: 0 });
    expect(result.contents.get("levels/0.bin")).toEqual(bytes.subarray(148));
  });

  it.each([
    [3, 2, 0, [24, 4, 4], "unknown"],
    [1, 4, 0, [16, 8, 4], "complete"],
    [1, 1, 4, [16, 8, 4], "complete"],
  ] as const)(
    "checks three KTX2 mip levels against %i by %i by %i",
    async (width, height, depth, sizes, status) => {
      const base = ktx2Fixture();
      const header = base.subarray(0, 80);
      const dfd = base.subarray(104, 148);
      const index = Buffer.alloc(24 * sizes.length);
      header.writeUInt32LE(width, 20);
      header.writeUInt32LE(height, 24);
      header.writeUInt32LE(depth, 28);
      header.writeUInt32LE(sizes.length, 40);
      header.writeUInt32LE(0, 44);
      header.writeUInt32LE(header.length + index.length, 48);
      const levels = sizes.map((length, i) => Buffer.alloc(length, i + 1));
      let offset = header.length + index.length + dfd.length;
      for (const i of [2, 1, 0]) {
        const length = levels[i]!.length;
        index.writeBigUInt64LE(BigInt(offset), i * 24);
        index.writeBigUInt64LE(BigInt(length), i * 24 + 8);
        index.writeBigUInt64LE(BigInt(length), i * 24 + 16);
        offset += length;
      }
      const bytes = Buffer.concat([header, index, dfd, ...levels.toReversed()]);
      const result = await read("ktx2", bytes);
      expect(result.coverage[0]).toMatchObject({
        status,
        limitations:
          status === "unknown" ? [expect.stringContaining("at most 2")] : [],
      });
      expect(result.metadata).toMatchObject({
        level_count: 3,
        extent_check: "consistent",
      });
      for (const [i, data] of levels.entries())
        expect(result.contents.get(`levels/${String(i)}.bin`)).toEqual(data);
    },
  );

  it("reads KTX 2.0 header, index and level ranges", async () => {
    const result = await read("ktx2", ktx2Fixture());
    expect(result.metadata).toMatchObject({
      kind: "ktx2",
      vk_format: 37,
      pixel_width: 4,
      level_count: 1,
      supercompression_scheme: 2,
      supercompression_name: "Zstandard",
      dfd: { offset: 104, length: 44 },
      levels: [{ offset: 148, length: 64, uncompressed_length: 64 }],
      extent_check: "consistent",
    });
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "dfd.bin",
      "levels/0.bin",
    ]);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it.each([
    ["first level byteOffset", 80],
    ["first level byteLength", 88],
    ["sgdByteOffset", 64],
  ] as const)(
    "reports an unsafe KTX2 %s at its file offset",
    async (_field, offset) => {
      const bytes = ktx2Fixture();
      bytes.writeBigUInt64LE(0xffff_ffff_ffff_ffffn, offset);
      await expect(read("ktx2", bytes)).rejects.toMatchObject({
        parseFailure: { kind: "malformed", format: "ktx2", offset },
      });
    },
  );

  it("reports a KTX2 level past the end of the file as truncated", async () => {
    const result = await read("ktx2", ktx2Fixture().subarray(0, 180));
    expect(result.metadata?.extent_check).toBe("truncated");
    expect(result.entries.map((entry) => entry.path)).toEqual(["dfd.bin"]);
  });

  it("keeps KTX2 coverage unknown for bytes between declared regions", async () => {
    const base = ktx2Fixture();
    const bytes = Buffer.concat([
      base.subarray(0, 148),
      Buffer.alloc(4096, 0xaa),
      base.subarray(148),
    ]);
    bytes.writeBigUInt64LE(148n + 4096n, 80);
    const result = await read("ktx2", bytes);
    expect(result.metadata?.extent_check).toBe("consistent");
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "dfd.bin",
      "levels/0.bin",
    ]);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "4096 byte(s) in 1 range(s), the first at offset 148, lie outside the header, level index and every declared region and were not exposed as entries.",
        ],
      },
    ]);
  });

  it("keeps KTX2 coverage unknown when a level aliases the header", async () => {
    const bytes = ktx2Fixture();
    bytes.writeBigUInt64LE(0n, 80);
    bytes.writeBigUInt64LE(212n, 88);
    const result = await read("ktx2", bytes);
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "dfd.bin",
      "levels/0.bin",
    ]);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "2 declared KTX2 region(s), the first at offset 0, overlap bytes already claimed by the header, level index or another declared region.",
        ],
      },
    ]);
  });

  it("keeps KTX2 coverage unknown when KVD aliases the DFD", async () => {
    const bytes = ktx2Fixture();
    bytes.writeUInt32LE(104, 56);
    bytes.writeUInt32LE(44, 60);
    const result = await read("ktx2", bytes);
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "dfd.bin",
      "kvd.bin",
      "levels/0.bin",
    ]);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "1 declared KTX2 region(s), the first at offset 104, overlap bytes already claimed by the header, level index or another declared region.",
        ],
      },
    ]);
  });

  it.each([
    [0, 128, "match byteLength 64"],
    [1, 64, "be zero for BasisLZ"],
  ] as const)(
    "retains KTX2 bytes when scheme %i contradicts the uncompressed level length",
    async (scheme, uncompressed, reason) => {
      const bytes = ktx2Fixture();
      bytes.writeUInt32LE(scheme, 44);
      bytes.writeBigUInt64LE(BigInt(uncompressed), 96);
      const result = await read("ktx2", bytes);
      expect(result.coverage).toEqual([
        { status: "unknown", limitations: [expect.stringContaining(reason)] },
      ]);
      expect(result.metadata).toMatchObject({
        extent_check: "consistent",
        levels: [
          { offset: 148, length: 64, uncompressed_length: uncompressed },
        ],
      });
      expect(result.contents.get("dfd.bin")).toEqual(bytes.subarray(104, 148));
      expect(result.contents.get("levels/0.bin")).toEqual(bytes.subarray(148));
    },
  );

  it.each([2, 3])(
    "allows a distinct KTX2 uncompressed length for scheme %i",
    async (scheme) => {
      const bytes = ktx2Fixture();
      bytes.writeUInt32LE(scheme, 44);
      bytes.writeBigUInt64LE(128n, 96);
      const result = await read("ktx2", bytes);
      expect(result.coverage).toEqual([
        { status: "complete", limitations: [] },
      ]);
    },
  );

  it("accepts zero KTX2 alignment padding before the SGD", async () => {
    const base = ktx2Fixture();
    const bytes = Buffer.concat([
      base.subarray(0, 148),
      Buffer.alloc(4),
      Buffer.alloc(8, 0x5a),
      base.subarray(148),
    ]);
    bytes.writeUInt32LE(1, 44);
    bytes.writeBigUInt64LE(152n, 64);
    bytes.writeBigUInt64LE(8n, 72);
    bytes.writeBigUInt64LE(160n, 80);
    bytes.writeBigUInt64LE(0n, 96);
    const result = await read("ktx2", bytes);
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "dfd.bin",
      "sgd.bin",
      "levels/0.bin",
    ]);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it.each([
    ["D32 SFLOAT S8 UINT", 130, 4],
    ["BC7", 145, 12],
    ["R64G64B64", 116, 20],
    ["ASTC 4x4 SFLOAT", 1000066000, 12],
    ["ASTC 12x12 SFLOAT", 1000066013, 12],
    ["PVRTC1 2BPP UNORM", 1000054000, 4],
    ["PVRTC2 4BPP SRGB", 1000054007, 4],
    ["R10X6G10X6B10X6A10X6", 1000156009, 4],
    ["B10X6G10X6R10X6G10X6 4:2:2", 1000156011, 4],
    ["R12X4G12X4B12X4A12X4", 1000156019, 4],
    ["B12X4G12X4R12X4G12X4 4:2:2", 1000156021, 4],
    ["G16B16G16R16 4:2:2", 1000156027, 4],
    ["B16G16R16G16 4:2:2", 1000156028, 4],
    ["ASTC 3x3x3 UNORM", 1000288000, 12, 3],
    ["ASTC 6x6x6 SFLOAT", 1000288029, 12, 6],
    ["R10X6G10X6B10X6A10X6 UINT", 1000609002, 4],
    ["R12X4G12X4B12X4A12X4 UINT", 1000609005, 4],
    ["R14X2G14X2B14X2A14X2 UINT", 1000609008, 4],
    ["R14X2G14X2B14X2A14X2 UNORM", 1000609011, 4],
  ] as const)(
    "accepts zero KTX2 mip padding for %s levels",
    async (_name, vkFormat, padding, depth: number = 0) => {
      const base = ktx2Fixture();
      const bytes = Buffer.concat([
        base.subarray(0, 148),
        Buffer.alloc(padding),
        base.subarray(148),
      ]);
      bytes.writeUInt32LE(vkFormat, 12);
      bytes.writeUInt32LE(depth, 28);
      bytes.writeUInt32LE(0, 44);
      bytes.writeBigUInt64LE(BigInt(148 + padding), 80);
      const result = await read("ktx2", bytes);
      expect(result.coverage).toEqual([
        { status: "complete", limitations: [] },
      ]);
    },
  );

  it.each([
    ["zero bytes beyond the format alignment", 37, 0, 4, 0],
    ["nonzero mip padding", 145, 0, 12, 0xaa],
    ["a format past the ASTC SFLOAT range", 1000066014, 0, 12, 0],
    ["nonzero ASTC SFLOAT mip padding", 1000066000, 0, 12, 0xaa],
    ["a format past the PVRTC range", 1000054008, 0, 4, 0],
    ["nonzero PVRTC mip padding", 1000054000, 0, 4, 0xaa],
    ["zero bytes beyond the PVRTC alignment", 1000054000, 0, 12, 0],
    ["a multi-planar format KTX2 prohibits", 1000156002, 0, 8, 0],
    ["a format past the ASTC 3D range", 1000288030, 0, 12, 0],
    ["padding before a supercompressed level", 145, 2, 12, 0],
  ] as const)(
    "keeps KTX2 coverage unknown for %s",
    async (_name, vkFormat, scheme, padding, fill) => {
      const base = ktx2Fixture();
      const bytes = Buffer.concat([
        base.subarray(0, 148),
        Buffer.alloc(padding, fill),
        base.subarray(148),
      ]);
      bytes.writeUInt32LE(vkFormat, 12);
      bytes.writeUInt32LE(scheme, 44);
      bytes.writeBigUInt64LE(BigInt(148 + padding), 80);
      const result = await read("ktx2", bytes);
      expect(result.coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            `${String(padding)} byte(s) in 1 range(s), the first at offset 148, lie outside the header, level index and every declared region and were not exposed as entries.`,
          ],
        },
      ]);
    },
  );

  it.each([
    ["A8", 1000470001, 1, 0],
    ["A1B5G5R5", 1000470000, 2, 0],
    ["A4R4G4B4", 1000340000, 2, 0],
    ["A4B4G4R4", 1000340001, 2, 0],
    ["R10X6", 1000156007, 2, 0],
    ["R12X4", 1000156017, 2, 0],
    ["R8 BOOL", 1000460000, 1, 0],
    ["R8 FLOAT8E5M2", 1000460003, 1, 0],
    ["R10X6 UINT", 1000609000, 2, 0],
    ["R12X4 UINT", 1000609003, 2, 0],
    ["R14X2 UINT", 1000609006, 2, 0],
    ["R14X2 UNORM", 1000609009, 2, 0],
    ["nonzero A8", 1000470001, 1, 0xaa],
  ] as const)(
    "accounts for KTX2 padding between %s levels",
    async (_name, vkFormat, texelBytes, fill) => {
      const base = ktx2Fixture();
      const index = Buffer.alloc(48);
      const levels = [
        { offset: 176, length: texelBytes * 4 },
        { offset: 172, length: texelBytes },
      ];
      levels.forEach(({ offset, length }, level) => {
        index.writeBigUInt64LE(BigInt(offset), level * 24);
        index.writeBigUInt64LE(BigInt(length), level * 24 + 8);
        index.writeBigUInt64LE(BigInt(length), level * 24 + 16);
      });
      const padding = 4 - texelBytes;
      const bytes = Buffer.concat([
        base.subarray(0, 80),
        index,
        base.subarray(104, 148),
        Buffer.alloc(texelBytes, 0x5a),
        Buffer.alloc(padding, fill),
        Buffer.alloc(texelBytes * 4, 0x5a),
      ]);
      bytes.writeUInt32LE(vkFormat, 12);
      bytes.writeUInt32LE(texelBytes, 16);
      bytes.writeUInt32LE(2, 20);
      bytes.writeUInt32LE(2, 24);
      bytes.writeUInt32LE(2, 40);
      bytes.writeUInt32LE(0, 44);
      bytes.writeUInt32LE(128, 48);
      const result = await read("ktx2", bytes);
      expect(result.entries.map((entry) => entry.path)).toEqual([
        "dfd.bin",
        "levels/0.bin",
        "levels/1.bin",
      ]);
      expect(result.coverage).toEqual(
        fill === 0
          ? [{ status: "complete", limitations: [] }]
          : [
              {
                status: "unknown",
                limitations: [
                  `${String(padding)} byte(s) in 1 range(s), the first at offset ${String(172 + texelBytes)}, lie outside the header, level index and every declared region and were not exposed as entries.`,
                ],
              },
            ],
      );
    },
  );

  it.each([
    { case: "exact padding", padding: 12, complete: true },
    { case: "unspecified plane size", padding: 12, planeBytes: 0 },
    { case: "extra padding", padding: 28 },
    { case: "inconsistent DFD length", padding: 12, descriptorBytes: 28 },
    { case: "short basic block", padding: 12, blockBytes: 16 },
    { case: "basic block past the DFD", padding: 12, blockBytes: 56 },
    { case: "unknown basic block version", padding: 12, version: 3 },
  ])("accounts for KTX2 mip padding with $case", async (sample) => {
    const base = ktx2Fixture();
    const dfd = uastcDfd();
    dfd.writeUInt32LE(sample.descriptorBytes ?? dfd.length, 0);
    dfd.writeUInt16LE(sample.version ?? 2, 8);
    dfd.writeUInt16LE(sample.blockBytes ?? 40, 10);
    dfd[20] = sample.planeBytes ?? 16;
    const bytes = Buffer.concat([
      base.subarray(0, 104),
      dfd,
      Buffer.alloc(sample.padding),
      base.subarray(148),
    ]);
    bytes.writeUInt32LE(0, 12);
    bytes.writeUInt32LE(0, 44);
    bytes.writeBigUInt64LE(BigInt(148 + sample.padding), 80);
    const result = await read("ktx2", bytes);
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "dfd.bin",
      "levels/0.bin",
    ]);
    expect(result.coverage).toEqual(
      sample.complete
        ? [{ status: "complete", limitations: [] }]
        : [
            {
              status: "unknown",
              limitations: [
                `${String(sample.padding)} byte(s) in 1 range(s), the first at offset 148, lie outside the header, level index and every declared region and were not exposed as entries.`,
              ],
            },
          ],
    );
  });

  it("does not let an empty KTX2 level extend the declared extent", async () => {
    const bytes = ktx2Fixture();
    bytes.writeBigUInt64LE(216n, 80);
    bytes.writeBigUInt64LE(0n, 88);
    const result = await read("ktx2", bytes);
    expect(result.entries.map((entry) => entry.path)).toEqual(["dfd.bin"]);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "KTX2 level 0 declares bytes 216..216 but the file ends at 212; the file is truncated and the region was not listed.",
          "64 byte(s) in 1 range(s), the first at offset 148, lie outside the header, level index and every declared region and were not exposed as entries.",
        ],
      },
    ]);
  });
});

describe("GPU asset root inventory", () => {
  it("inventories a GLB root with its regions hashed and classified", async () => {
    const graph = await inventoryArtifact(
      await write("model.glb", glbFixture()),
    );
    expect(graph.manifest.root_format).toBe("glb");
    expect(graph.coverage.status).toBe("complete");
    expect(
      graph.occurrences.find((row) => row.logical_path === "images/0.png"),
    ).toMatchObject({
      hash_status: "verified",
      format_metadata: { kind: "gpu-asset-region", role: "image", index: 0 },
    });
  });
});

describe("KTX mip padding", () => {
  it.each([
    ["little-endian", true, [0x41], 1, 1],
    ["big-endian", false, [0x41, 0x42], 2, 0],
  ] as const)(
    "reports nonzero %s mip padding as unknown coverage",
    async (_order, littleEndian, hidden, count, skipped) => {
      const clean = ktxPalettedFixture(0x8b95, littleEndian);
      const paddingStart = 68 + 256 * 3 + 5;
      expect(clean.length - paddingStart).toBe(3);
      const before = await read("ktx", clean);
      expect(before.coverage).toMatchObject([{ status: "complete" }]);

      const first = paddingStart + skipped;
      const dirty = Buffer.from(clean);
      dirty.set(hidden, first);
      const after = await read("ktx", dirty);
      expect(entryRegions(after.entries)).toEqual(entryRegions(before.entries));
      expect(after.coverage).toMatchObject([
        {
          status: "unknown",
          limitations: expect.arrayContaining([
            `${String(count)} nonzero byte(s) in KTX mip padding, the first at offset ${String(first)}, were not exposed as entries.`,
          ]),
        },
      ]);
    },
  );
});
