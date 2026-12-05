import {
  entryRegions,
  readArtifactEntries,
} from "../../../tests/fixtures/artifactEntries.js";
import { recognitionInput } from "../../../tests/fixtures/artifactFormatRecognition.js";

import { describe, expect, it } from "vitest";

import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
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
    [47, 4],
    [67, 4],
    [87, 4],
    [93, 4],
    [48, 2],
    [59, 2],
    [85, 2],
    [86, 2],
    [115, 2],
    [60, 1],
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
      }
    },
  );

  it.each([
    { dxgiFormat: 66, width: 9, pitch: 2, layers: 2, expected: 14 },
    { dxgiFormat: 68, width: 6, pitch: 12, layers: 1, expected: 44 },
    { dxgiFormat: 69, width: 6, pitch: 12, layers: 1, expected: 44 },
  ])(
    "rounds each mip row of packed DXGI format $dxgiFormat before sizing the payload",
    async ({ dxgiFormat, width, pitch, layers, expected }) => {
      for (const [delta, extent] of [
        [0, "consistent"],
        [-1, "truncated"],
        [1, "trailing-bytes"],
      ] as const) {
        const bytes = ddsDx10Fixture(dxgiFormat, expected + delta, {
          width,
          height: 3,
          pitch,
          mips: 2,
          layers,
        });
        const result = await read("dds", bytes);
        expect(result.metadata).toMatchObject({
          dx10: { dxgi_format: dxgiFormat, array_size: layers },
          expected_payload_bytes: expected,
          payload_bytes: expected + delta,
          extent_check: extent,
        });
        expect(
          result.contents.get("payload.bin")?.equals(bytes.subarray(148)),
        ).toBe(true);
      }
    },
  );

  it.each(["RGBG", "GRGB"])("sizes legacy packed %s rows", async (fourCc) => {
    // Four texels have two four-byte RGB pairs in each of three rows.
    const bytes = ddsDx10Fixture(68, 23, { width: 4, height: 3, pitch: 8 });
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
  });

  it("leaves a padded packed DDS pitch unresolved", async () => {
    const bytes = ddsDx10Fixture(66, 12, { width: 9, height: 3, pitch: 4 });
    const result = await read("dds", bytes);
    expect(result.metadata).toMatchObject({
      expected_payload_bytes: null,
      payload_bytes: 12,
      extent_check: "consistent",
    });
    expect(result.coverage[0]?.limitations).toContain(
      "The DDS rows are padded to a declared pitch; the payload size was not derived.",
    );
  });

  it.each([100, 114])(
    "does not derive a payload size for DXGI format %i",
    async (dxgiFormat) => {
      const result = await read("dds", ddsDx10Fixture(dxgiFormat, 17));
      expect(result.metadata).toMatchObject({
        expected_payload_bytes: null,
        payload_bytes: 17,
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
  /** A legacy uncompressed DDS: 24-bit RGB, 1x2, rows padded to `pitch`. */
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
      // Pad the replacement so chunk lengths and alignment are unchanged.
      const edited = Buffer.from(
        text.replace(from, to.padEnd(from.length, " ")),
        "latin1",
      );
      const result = await read("glb", edited);
      expect(result.metadata).toMatchObject({ external_images: 1 });
      expect(result.coverage[0]?.status).toBe("unknown");
    },
  );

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
    const json = Buffer.from("[]  ", "utf8");
    const body = Buffer.concat([
      Buffer.from([json.length, 0, 0, 0]),
      Buffer.from("JSON", "latin1"),
      json,
    ]);
    const header = Buffer.alloc(12);
    header.write("glTF", 0, "latin1");
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(12 + body.length, 8);
    const result = await read("glb", Buffer.concat([header, body]));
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
    const padded = Buffer.from(
      raw + " ".repeat((4 - (raw.length % 4)) % 4),
      "utf8",
    );
    const chunkHeader = Buffer.alloc(8);
    chunkHeader.writeUInt32LE(padded.length, 0);
    chunkHeader.write("JSON", 4, "latin1");
    const header = Buffer.alloc(12);
    header.write("glTF", 0, "latin1");
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(12 + chunkHeader.length + padded.length, 8);
    const graph = await inventoryArtifact(
      await write(
        "bad-images.glb",
        Buffer.concat([header, chunkHeader, padded]),
      ),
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
  });

  it.each([
    [163, 1, 2, 0],
    [166, 1, 1, 1],
    [237, 191, 211, 128],
  ])(
    "preserves the KTX2 basic color declarations for model %i",
    async (model, primaries, transfer, flags) => {
      const bytes = ktx2Fixture();
      const start = bytes.readUInt32LE(48);
      bytes.writeUInt32LE(0, 12); // VK_FORMAT_UNDEFINED
      bytes.writeUInt32LE(44, start);
      bytes.writeUInt32LE(0, start + 4);
      bytes.writeUInt16LE(2, start + 8);
      bytes.writeUInt16LE(40, start + 10);
      bytes.set([model, primaries, transfer, flags], start + 12);
      const result = await read("ktx2", bytes);
      expect(result.metadata).toMatchObject({
        vk_format: 0,
        basic_descriptor: {
          color_model: model,
          color_primaries: primaries,
          transfer_function: transfer,
          flags,
        },
      });
      expect(result.contents.get("dfd.bin")).toEqual(
        bytes.subarray(start, start + 44),
      );
    },
  );

  it.each([
    ["total size", 0, 28],
    ["vendor", 4, 1],
    ["descriptor type", 6, 2],
    ["version", 8, 3],
    ["short block", 10, 20],
    ["overlong block", 10, 56],
    ["partial sample", 10, 32],
  ] as const)(
    "omits color facts for an unknown or inconsistent KTX2 %s",
    async (_field, offset, value) => {
      const bytes = ktx2Fixture();
      const start = bytes.readUInt32LE(48);
      bytes.writeUInt32LE(44, start);
      bytes.writeUInt32LE(0, start + 4);
      bytes.writeUInt16LE(2, start + 8);
      bytes.writeUInt16LE(40, start + 10);
      bytes.writeUInt16LE(value, start + offset);
      const result = await read("ktx2", bytes);
      expect(result.metadata).not.toHaveProperty("basic_descriptor");
      expect(result.contents.get("dfd.bin")).toEqual(
        bytes.subarray(start, start + 44),
      );
    },
  );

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
