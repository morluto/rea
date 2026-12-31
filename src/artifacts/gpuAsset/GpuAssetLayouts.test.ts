import { describe, expect, it } from "vitest";

import { ddsLayout, glbLayout } from "./GpuAssetLayouts.js";
import { ddsDx10Fixture, GLB_IMAGE, glbWithJson } from "./gpuAsset.fixture.js";

const readGlb = (bytes: Buffer) =>
  glbLayout(bytes.subarray(0, 4096), bytes.length, (offset, length) =>
    Promise.resolve(bytes.subarray(offset, offset + length)),
  );

describe("DDS DX10 volume array size", () => {
  const volume = (layers: number, mips = 1) => {
    const bytes = ddsDx10Fixture(98, 32, { width: 4, height: 4, layers, mips });
    bytes.writeUInt32LE(bytes.readUInt32LE(8) | 0x800000, 8);
    bytes.writeUInt32LE(2, 24);
    bytes.writeUInt32LE(0x200000, 112);
    bytes.writeUInt32LE(4, 132);
    return ddsLayout(bytes, bytes.length);
  };
  it.each([0, 2, 0xffff_ffff])(
    "keeps the mip limit visible when the array size is %i",
    (layers) => {
      const layout = volume(layers, 33);
      expect(layout.regionsExamined).toBe("unknown");
      expect(layout.metadata).toMatchObject({
        mip_map_count: 33,
        dx10: { array_size: layers },
        expected_payload_bytes: null,
      });
      expect(layout.limitations).toEqual(
        expect.arrayContaining([
          expect.stringContaining("arraySize"),
          expect.stringContaining("33 mip levels"),
        ]),
      );
    },
  );

  it.each([0, 1, 2])("checks a 3D texture with arraySize %i", (layers) => {
    const layout = volume(layers);
    expect(layout.metadata).toMatchObject({
      dx10: { array_size: layers },
      expected_payload_bytes: layers === 1 ? 32 : null,
      extent_check: "consistent",
    });
    expect(layout.regionsExamined).toBe(layers === 1 ? "complete" : "unknown");
    expect(layout.limitations).toEqual(
      layers === 1 ? [] : [expect.stringContaining("arraySize")],
    );
    expect(layout.regions).toMatchObject([{ offset: 148, length: 32 }]);
  });
});

describe("DDS DX10 cubemap resource dimension", () => {
  const cube = (dimension: number, payloadBytes: number) => {
    const bytes = ddsDx10Fixture(98, payloadBytes, {
      width: 4,
      height: 4,
      layers: 1,
    });
    bytes.writeUInt32LE(dimension, 132);
    bytes.writeUInt32LE(0x4, 136);
    return ddsLayout(bytes, bytes.length);
  };

  it.each([1, 2, 4])(
    "leaves the payload size unknown for TEXTURECUBE with resource dimension %i",
    (dimension) => {
      const layout = cube(dimension, 96);
      expect(layout.metadata).toMatchObject({
        dx10: { resource_dimension: dimension, misc_flag: 0x4 },
        expected_payload_bytes: null,
      });
      expect(layout.regionsExamined).toBe("unknown");
      expect(layout.limitations).toEqual([
        expect.stringContaining("resource dimension"),
      ]);
    },
  );

  it("keeps checking a 2D cubemap payload", () => {
    const layout = cube(3, 96);
    expect(layout.metadata).toMatchObject({
      dx10: { resource_dimension: 3, misc_flag: 0x4 },
      expected_payload_bytes: 96,
      extent_check: "consistent",
    });
    expect(layout.regionsExamined).toBe("complete");
    expect(layout.limitations).toEqual([]);
  });
});

describe("DDS legacy cubemap declarations", () => {
  const legacy = (caps2: number, payloadBytes: number) => {
    const bytes = Buffer.alloc(128 + payloadBytes, 0x55);
    bytes.write("DDS ", 0, "latin1");
    bytes.writeUInt32LE(124, 4);
    bytes.writeUInt32LE(0x81007, 8);
    bytes.writeUInt32LE(4, 12);
    bytes.writeUInt32LE(4, 16);
    bytes.writeUInt32LE(16, 20);
    bytes.writeUInt32LE(2, 24);
    bytes.writeUInt32LE(1, 28);
    bytes.writeUInt32LE(32, 76);
    bytes.writeUInt32LE(0x4, 80);
    bytes.write("DXT1", 84, "latin1");
    bytes.writeUInt32LE(0x1000, 108);
    bytes.writeUInt32LE(caps2, 112);
    return ddsLayout(bytes, bytes.length);
  };

  it("counts all six face bits on a complete legacy cubemap", () => {
    const layout = legacy(0x200 | (0x3f << 10), 48);
    expect(layout.metadata).toMatchObject({
      expected_payload_bytes: 48,
      extent_check: "consistent",
    });
    expect(layout.regionsExamined).toBe("complete");
    expect(layout.limitations).toEqual([]);
  });

  it("leaves the payload size unknown when a legacy cubemap omits face bits", () => {
    const layout = legacy(0x200 | (0x3 << 10), 16);
    expect(layout.metadata).toMatchObject({
      caps2: 0x200 | (0x3 << 10),
      expected_payload_bytes: null,
    });
    expect(layout.regionsExamined).toBe("unknown");
    expect(layout.limitations).toEqual([
      expect.stringContaining("2 of six face bits"),
    ]);
  });

  it("leaves the payload size unknown when caps2 declares both a volume and a cubemap", () => {
    const layout = legacy(0x200000 | 0x200 | (0x3f << 10), 16);
    expect(layout.metadata).toMatchObject({
      caps2: 0x200000 | 0x200 | (0x3f << 10),
      expected_payload_bytes: null,
    });
    expect(layout.regionsExamined).toBe("unknown");
    expect(layout.limitations).toEqual([
      expect.stringContaining("both a volume and a cubemap"),
    ]);
  });
});

describe("GLB JSON root and images member shape", () => {
  it.each([
    ["an array", "[]"],
    ["null", "null"],
    ["a number", "42"],
    ["a string", '"text"'],
    ["a boolean", "true"],
  ] as const)(
    "marks a JSON chunk whose root is %s as invalid with unknown coverage",
    async (_label, jsonText) => {
      const layout = await readGlb(glbWithJson(jsonText));
      expect(layout.metadata).toMatchObject({
        kind: "glb",
        json_status: "invalid",
        asset_version: null,
        asset_generator: null,
        counts: {},
        extensions_used: [],
        external_images: 0,
        extent_check: "consistent",
      });
      expect(layout.regions.map(({ path }) => path)).toEqual([
        "chunks/0.json",
        "chunks/1.bin",
      ]);
      expect(layout.regionsExamined).toBe("unknown");
      expect(layout.limitations).toEqual([
        "The GLB JSON chunk is not a readable JSON object; collection counts were not read.",
      ]);
    },
  );

  it.each([
    ["omitted images", '{"asset":{"version":"2.0"}}'],
    ["empty images array", '{"asset":{"version":"2.0"},"images":[]}'],
  ] as const)(
    "keeps coverage complete for a valid object root with %s",
    async (_label, jsonText) => {
      const layout = await readGlb(glbWithJson(jsonText));
      expect(layout.metadata).toMatchObject({
        json_status: "parsed",
        asset_version: "2.0",
        extent_check: "consistent",
      });
      expect(layout.regionsExamined).toBe("complete");
      expect(layout.limitations).toEqual([]);
    },
  );

  it.each([
    ["a string", '"not-an-array"'],
    ["an object", "{}"],
    ["null", "null"],
    ["a number", "0"],
    ["a boolean", "false"],
  ] as const)(
    "keeps coverage unknown when images is %s instead of an array",
    async (_label, rawImages) => {
      const layout = await readGlb(
        glbWithJson(`{"asset":{"version":"2.0"},"images":${rawImages}}`),
      );
      expect(layout.metadata).toMatchObject({
        json_status: "parsed",
        asset_version: "2.0",
        counts: {},
        extent_check: "consistent",
      });
      expect(layout.regions.map(({ path }) => path)).toEqual([
        "chunks/0.json",
        "chunks/1.bin",
      ]);
      expect(layout.regionsExamined).toBe("unknown");
      expect(layout.limitations).toEqual([
        "The GLB images member is not a JSON array; embedded images were not listed.",
      ]);
    },
  );
});

describe("GLB-stored buffer coverage", () => {
  const document = JSON.stringify({
    asset: { version: "2.0" },
    buffers: [{ byteLength: 32 }],
    bufferViews: [{ buffer: 0, byteLength: 32 }],
  });

  it.each([
    ["JSON", 1, "JSON"],
    ["BIN\0", 2, "BIN"],
    ["EXT0", 1, "BIN"],
  ] as const)(
    "flags %s at index %i without discarding readable chunks",
    async (tag, position, misplaced) => {
      const original = glbWithJson(document, Buffer.alloc(32));
      const at = position === 1 ? original.length - 40 : original.length;
      const extra = Buffer.from("\x04\0\0\0" + tag + "{}  ", "latin1");
      const bytes = Buffer.concat([
        original.subarray(0, at),
        extra,
        original.subarray(at),
      ]);
      bytes.writeUInt32LE(bytes.length, 8);
      const layout = await readGlb(bytes);
      expect(layout.metadata.extent_check).toBe("consistent");
      expect(layout.regionsExamined).toBe("unknown");
      expect(layout.regions).toHaveLength(3);
      const dataOffset = at + (tag === "EXT0" ? extra.length : 0) + 8;
      expect(layout.limitations).toEqual([
        expect.stringContaining(
          `The ${misplaced} chunk with data at offset ${String(dataOffset)} is out of place.`,
        ),
      ]);
      expect(layout.metadata.asset_version).toBe("2.0");
    },
  );

  it("reports the first of two misplaced BIN chunks by its data offset", async () => {
    const original = glbWithJson(document, Buffer.alloc(32));
    const duplicate = Buffer.from("\x04\0\0\0BIN\0data", "latin1");
    const bytes = Buffer.concat([original, duplicate, duplicate]);
    bytes.writeUInt32LE(bytes.length, 8);

    const layout = await readGlb(bytes);
    expect(layout.regionsExamined).toBe("unknown");
    expect(layout.regions).toHaveLength(4);
    expect(layout.limitations).toEqual([
      expect.stringContaining(
        `The BIN chunk with data at offset ${String(original.length + 8)} is out of place.`,
      ),
    ]);
  });

  it("allows an extension after the standard chunks", async () => {
    const bytes = Buffer.concat([
      glbWithJson(document, Buffer.alloc(32)),
      Buffer.from("\x04\0\0\0EXT0data", "latin1"),
    ]);
    bytes.writeUInt32LE(bytes.length, 8);
    const layout = await readGlb(bytes);
    expect(layout.regionsExamined).toBe("complete");
    expect(layout.regions).toHaveLength(3);
    expect(layout.limitations).toEqual([]);
  });

  it("reports an absent BIN chunk even when there are no images", async () => {
    const layout = await readGlb(glbWithJson(document, Buffer.alloc(0)));
    expect(layout.regionsExamined).toBe("unknown");
    expect(layout.limitations).toEqual([
      expect.stringContaining("no BIN chunk"),
    ]);
    expect(layout.metadata.extent_check).toBe("consistent");
    expect(layout.regions.map(({ path }) => path)).toEqual(["chunks/0.json"]);
  });

  it("retains a shorter BIN chunk and a fully contained sibling image", async () => {
    const bytes = glbWithJson(
      JSON.stringify({
        asset: { version: "2.0" },
        buffers: [{ byteLength: 32 }],
        bufferViews: [{ buffer: 0, byteLength: GLB_IMAGE.length }],
        images: [{ bufferView: 0, mimeType: "image/png" }],
      }),
    );
    const layout = await readGlb(bytes);
    expect(layout.regionsExamined).toBe("unknown");
    expect(layout.limitations).toEqual([
      expect.stringContaining("BIN chunk declares 16 bytes"),
    ]);
    expect(layout.metadata.extent_check).toBe("consistent");
    expect(layout.regions.map(({ path }) => path)).toEqual([
      "chunks/0.json",
      "chunks/1.bin",
      "images/0.png",
    ]);
  });

  it("does not report an absent chunk when the chunk header is truncated", async () => {
    const bytes = glbWithJson(document, Buffer.alloc(32));
    const layout = await readGlb(bytes.subarray(0, -36));
    expect(layout.metadata.extent_check).toBe("truncated");
    expect(layout.limitations).toEqual([
      expect.stringContaining("is truncated"),
    ]);
  });

  it("allows BIN padding beyond the declared buffer length", async () => {
    const layout = await readGlb(
      glbWithJson(
        JSON.stringify({
          asset: { version: "2.0" },
          buffers: [{ byteLength: 13 }],
        }),
      ),
    );
    expect(layout.regionsExamined).toBe("complete");
    expect(layout.limitations).toEqual([]);
  });

  it("does not require a BIN chunk for external or secondary buffers", async () => {
    const layout = await readGlb(
      glbWithJson(
        JSON.stringify({
          asset: { version: "2.0" },
          buffers: [{ uri: "mesh.bin", byteLength: 32 }, { byteLength: 32 }],
        }),
        Buffer.alloc(0),
      ),
    );
    expect(layout.regionsExamined).toBe("complete");
    expect(layout.limitations).toEqual([]);
  });
});

describe("GLB image bufferView and buffer resolution", () => {
  it("keeps BIN padding in the chunk and out of embedded image ranges", async () => {
    const logicalLength = GLB_IMAGE.length - 3;
    const layout = await readGlb(
      glbWithJson(
        JSON.stringify({
          asset: { version: "2.0" },
          buffers: [{ byteLength: logicalLength }],
          bufferViews: [
            { buffer: 0, byteLength: logicalLength },
            { buffer: 0, byteLength: logicalLength + 1 },
            { buffer: 0, byteOffset: logicalLength, byteLength: 1 },
          ],
          images: [0, 1, 2].map((bufferView) => ({
            bufferView,
            mimeType: "image/png",
          })),
        }),
      ),
    );
    expect(layout.regionsExamined).toBe("unknown");
    expect(
      layout.regions.map(({ path, length }) => ({ path, length })),
    ).toEqual([
      { path: "chunks/0.json", length: expect.any(Number) },
      { path: "chunks/1.bin", length: GLB_IMAGE.length },
      { path: "images/0.png", length: logicalLength },
    ]);
  });

  it("admits an embedded image with omitted byteOffset ending exactly at binLength alongside external URI images", async () => {
    const layout = await readGlb(
      glbWithJson(
        JSON.stringify({
          asset: { version: "2.0" },
          buffers: [
            { byteLength: GLB_IMAGE.length },
            { uri: "textures.bin", byteLength: 64 },
          ],
          bufferViews: [
            { buffer: 0, byteLength: GLB_IMAGE.length },
            { buffer: 1, byteLength: 64 },
          ],
          images: [
            { bufferView: 0, mimeType: "image/png" },
            { bufferView: 1, mimeType: "image/png" },
            { uri: "albedo.png" },
          ],
        }),
      ),
    );
    expect(layout.regionsExamined).toBe("complete");
    expect(layout.limitations).toEqual([]);
    expect(layout.metadata.external_images).toBe(2);
    expect(
      layout.regions.map(({ path, length }) => ({ path, length })),
    ).toEqual([
      { path: "chunks/0.json", length: expect.any(Number) },
      { path: "chunks/1.bin", length: GLB_IMAGE.length },
      { path: "images/0.png", length: GLB_IMAGE.length },
    ]);
  });

  it.each(["atlas.bin", "data:application/octet-stream;base64,AQIDBA=="])(
    "checks image views against the declared buffer length for %s",
    async (uri) => {
      const layout = await readGlb(
        glbWithJson(
          JSON.stringify({
            asset: { version: "2.0" },
            buffers: [{ uri, byteLength: 4 }],
            bufferViews: [
              { buffer: 0, byteOffset: 1, byteLength: 4 },
              { buffer: 0, byteLength: 4 },
            ],
            images: [
              { bufferView: 0, mimeType: "image/png" },
              { bufferView: 1, mimeType: "image/png" },
            ],
          }),
          Buffer.alloc(0),
        ),
      );
      expect(layout.regionsExamined).toBe("unknown");
      expect(layout.limitations).toEqual([
        expect.stringContaining("1 GLB image"),
      ]);
      expect(layout.metadata.external_images).toBe(uri === "atlas.bin" ? 2 : 0);
      expect(layout.regions.map(({ path }) => path)).toEqual(["chunks/0.json"]);
    },
  );

  it.each(["atlas.bin", "data:application/octet-stream;base64,AQIDBA=="])(
    "applies the same nonempty range rule to BIN and %s",
    async (uri) => {
      for (const [byteOffset, byteLength, valid] of [
        [undefined, 4, true],
        [3, 1, true],
        [4, 1, false],
        [1, 3, true],
        [0, 0, false],
        [1, undefined, false],
        [-1, 1, false],
        [0, 1.5, false],
        [Number.MAX_SAFE_INTEGER, 2, false],
      ] as const) {
        const images = [
          { bufferView: 0, mimeType: "image/png" },
          { bufferView: 1, mimeType: "image/png" },
        ];
        const buffers = [{ byteLength: 4 }, { byteLength: 4, uri }];
        for (const buffer of [0, 1]) {
          const bufferViews = [
            { buffer, byteOffset, byteLength },
            { buffer: 0, byteLength: 4 },
          ];
          const layout = await readGlb(
            glbWithJson(
              JSON.stringify({
                asset: { version: "2.0" },
                images,
                buffers,
                bufferViews,
              }),
              Buffer.from([1, 2, 3, 4]),
            ),
          );
          expect(layout.regionsExamined).toBe(valid ? "complete" : "unknown");
          expect(layout.metadata.external_images).toBe(
            buffer === 1 && uri === "atlas.bin" ? 1 : 0,
          );
          expect(
            layout.regions
              .filter((q) => q.role === "image")
              .map((q) => q.index),
          ).toEqual(buffer === 0 && valid ? [0, 1] : [1]);
        }
      }
    },
  );

  it("does not count data URI images or data URI buffers as external", async () => {
    const layout = await readGlb(
      glbWithJson(
        JSON.stringify({
          asset: { version: "2.0" },
          buffers: [
            {
              uri: `data:application/octet-stream;base64,${GLB_IMAGE.toString("base64")}`,
              byteLength: GLB_IMAGE.length,
            },
          ],
          bufferViews: [{ buffer: 0, byteLength: GLB_IMAGE.length }],
          images: [
            {
              uri: `data:image/png;base64,${GLB_IMAGE.toString("base64")}`,
            },
            { bufferView: 0, mimeType: "image/png" },
            { uri: "cesium.png" },
          ],
        }),
        Buffer.alloc(0),
      ),
    );
    expect(layout.regionsExamined).toBe("complete");
    expect(layout.limitations).toEqual([]);
    expect(layout.metadata.external_images).toBe(1);
    expect(layout.regions.map(({ path }) => path)).toEqual(["chunks/0.json"]);
  });

  it.each([
    [
      "a non-object image element before a valid sibling",
      {
        images: [null, { bufferView: 0, mimeType: "image/png" }],
      },
      ["chunks/0.json", "chunks/1.bin", "images/1.png"],
    ],
    [
      "a non-array bufferViews collection",
      {
        bufferViews: "not-an-array",
      },
      ["chunks/0.json", "chunks/1.bin"],
    ],
    [
      "a non-object bufferView entry",
      {
        bufferViews: [null],
      },
      ["chunks/0.json", "chunks/1.bin"],
    ],
    [
      "a non-array buffers collection",
      {
        buffers: {},
      },
      ["chunks/0.json", "chunks/1.bin"],
    ],
    [
      "a non-object buffers[0] entry",
      {
        buffers: [null],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: GLB_IMAGE.length },
        ],
      },
      ["chunks/0.json", "chunks/1.bin"],
    ],
    [
      "a buffer without a declared byte length",
      {
        buffers: [{}],
      },
      ["chunks/0.json", "chunks/1.bin"],
    ],
    [
      "an explicit null URI on the first buffer",
      {
        buffers: [{ uri: null, byteLength: GLB_IMAGE.length }],
      },
      ["chunks/0.json", "chunks/1.bin"],
    ],
    [
      "a numeric URI on the first buffer",
      {
        buffers: [{ uri: 0, byteLength: GLB_IMAGE.length }],
      },
      ["chunks/0.json", "chunks/1.bin"],
    ],
    [
      "an empty image view before a valid sibling",
      {
        bufferViews: [
          { buffer: 0, byteLength: 0 },
          { buffer: 0, byteLength: GLB_IMAGE.length },
        ],
        images: [
          { bufferView: 0, mimeType: "image/png" },
          { bufferView: 1, mimeType: "image/png" },
        ],
      },
      ["chunks/0.json", "chunks/1.bin", "images/1.png"],
    ],
    [
      "an explicit null byteOffset",
      {
        bufferViews: [
          { buffer: 0, byteOffset: null, byteLength: GLB_IMAGE.length },
        ],
      },
      ["chunks/0.json", "chunks/1.bin"],
    ],
    [
      "a byteOffset past binLength with zero byteLength",
      {
        bufferViews: [
          { buffer: 0, byteOffset: GLB_IMAGE.length + 1, byteLength: 0 },
        ],
      },
      ["chunks/0.json", "chunks/1.bin"],
    ],
    [
      "a bufferView extending one byte past binLength",
      {
        bufferViews: [
          { buffer: 0, byteOffset: 1, byteLength: GLB_IMAGE.length },
        ],
      },
      ["chunks/0.json", "chunks/1.bin"],
    ],
  ] as const)(
    "keeps coverage unknown for %s while retaining valid sibling regions",
    async (_label, overrides, expectedPaths) => {
      const document = {
        asset: { version: "2.0" },
        buffers: [{ byteLength: GLB_IMAGE.length }],
        bufferViews: [{ buffer: 0, byteLength: GLB_IMAGE.length }],
        images: [{ bufferView: 0, mimeType: "image/png" }],
        ...overrides,
      };
      const layout = await readGlb(glbWithJson(JSON.stringify(document)));
      expect(layout.metadata.json_status).toBe("parsed");
      expect(layout.regionsExamined).toBe("unknown");
      expect(layout.metadata.external_images).toBe(0);
      expect(layout.regions.map(({ path }) => path)).toEqual(expectedPaths);
      expect(layout.limitations).toEqual([
        "1 GLB image(s) name no URI and no bufferView that resolves inside the BIN chunk; they were not listed.",
      ]);
    },
  );
});
