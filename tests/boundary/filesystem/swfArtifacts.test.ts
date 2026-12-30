import { deflateSync } from "node:zlib";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { extractArtifact } from "../../../src/artifacts/extraction/ArtifactExtraction.js";
import {
  resolveArtifactReaderLimits,
  type ArtifactReaderLimitsInput,
} from "../../../src/domain/artifactReaderLimits.js";
import {
  inventoryArtifact,
  scanArtifactInventory,
} from "../../fixtures/artifactInventory.js";
import { withArtifactResourceScope } from "../../fixtures/artifactResourceScope.js";
import { haxeBatches, mtascEcho } from "../../fixtures/swfCompiler.js";
import {
  embeddedImages,
  splitImagePayload,
  splitJpeg,
} from "../../fixtures/swfImage.js";
import {
  catalogAbc,
  swfBinaryData as binary,
  swfMovie as movie,
  swfTag as tag,
  traceAbc,
} from "../../fixtures/swfMovie.js";
import { morphShape, swfShape } from "../../fixtures/swfShape.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { sha256 } from "../../support/sha256.js";

const inspect = async (path: string, limits?: ArtifactReaderLimitsInput) => {
  const inventory = await inventoryArtifact(
    path,
    limits && { readerLimits: resolveArtifactReaderLimits(limits) },
  );
  expect(inventory.manifest.root_format).toBe("swf");
  expect(inventory.coverage.status).toBe("complete");
  return inventory;
};

const extract = (
  inputPath: string,
  outputRoot: string,
  occurrenceIds?: readonly string[],
) =>
  withArtifactResourceScope((resourceScope) =>
    extractArtifact({
      inputPath,
      outputRoot,
      inputFormat: "swf",
      environment: {},
      integrityPolicy: "fail",
      resourceScope,
      ...(occurrenceIds && { occurrenceIds }),
    }),
  );

it("returns inferred AVM1 source and preserves the action block when reconstruction reaches its budget", async () => {
  const root = await createTestTempDirectory("rea-swf-actions-");
  const path = join(root, "actions.swf");
  const actions = Buffer.from([0x96, 5, 0, 0, 65, 34, 10, 0, 0x26, 0]);
  await writeFile(path, movie([tag(12, actions)]));
  for (const [limit, expected] of [
    [128, { status: "inferred", source: 'trace("A\\"\\n");' }],
    [1, { status: "limited", offset: 0 }],
  ] as const) {
    const script = (await inspect(path, { swf: { symbol_bytes: limit } }))
      .occurrences[1];
    expect(script?.format_metadata).toMatchObject({
      kind: "swf-script",
      reconstruction: expected,
    });
    expect(script?.source_location).toEqual({
      offset: 18,
      length: actions.length,
    });
  }
});

it.each([
  {
    compiler: "MTASC 1.14",
    sample: mtascEcho,
    expected: [
      {
        tag_code: 59,
        init_sprite_id: 0x5000,
        reconstruction: {
          status: "inferred",
          source: [
            "if (!(Echo)) {",
            "  var register0;",
            '  (_global)["Echo"] = (register0 = function() {});',
            '  var register1 = (register0)["prototype"];',
            '  (register0)["main"] = function() {',
            '    trace("postcard");',
            "    var register2 = { get: 1, set: 2, to: 3 };",
            "    var register3 = 0;",
            "    for (var key in register2) {",
            "      register3 = ((register3 * 10) + (register2)[key]);",
            "    }",
            "    trace(register3);",
            "  };",
            "  ASSetPropFlags(register1, null, 1);",
            "}",
          ].join("\n"),
        },
      },
      {
        tag_code: 12,
        reconstruction: {
          status: "inferred",
          source: 'var register0 = "MTASC_MAIN";\n(Echo)["main"](this);',
        },
      },
    ],
  },
  {
    compiler: "Haxe 4.3.7",
    sample: haxeBatches,
    expected: [
      {
        tag_code: 82,
        abc: {
          methods: [
            {
              code_bytes: 91,
              reconstruction: {
                status: "inferred",
                source: expect.stringContaining(
                  [
                    "  case 0:",
                    "    while ((local3 < arg2)) {",
                    "      local3 = int(int(local3) + 1);",
                    "      if ((local3 > 3)) {",
                    "        break;",
                    "      }",
                    "    }",
                    "    break;",
                    "  case 1:",
                  ].join("\n"),
                ),
              },
            },
            { method_index: 1 },
          ],
        },
      },
    ],
  },
])(
  "keeps $compiler listings and original bytecode together",
  async ({ sample, expected }) => {
    const root = await createTestTempDirectory("rea-swf-compiler-");
    const path = join(root, "movie.swf");
    const { movie: input, scripts } = sample();
    await writeFile(path, input);
    const inventory = await inspect(path);
    const rows = inventory.occurrences.slice(1);
    expect(rows.map((row) => row.format_metadata)).toMatchObject(expected);
    const output = join(root, "output");
    await extract(
      path,
      output,
      rows.map((row) => row.occurrence_id),
    );
    for (const [i, row] of rows.entries()) {
      const bytes = await readFile(join(output, row.logical_path));
      expect(bytes.equals(scripts[i]!)).toBe(true);
    }
  },
);

it("extracts the same ActionScript from a ZWS movie", async () => {
  const root = await createTestTempDirectory("rea-swf-zws-");
  const path = join(root, "movie.swf");
  const abc = traceAbc([0x06, 2, 0x47], {
    signature: [0, 0, 0, 0x40],
    secondBody: [0x2c, 2, 0x48],
  });
  const catalog = catalogAbc();
  const actions = Buffer.concat([
    Buffer.of(4, 0x96, 7, 0, 0),
    Buffer.from("again"),
    Buffer.of(0, 0x1c, 0x9d, 2, 0, 0xef, 0xff, 7, 0),
  ]);
  const tags = [
    tag(12, actions),
    tag(82, Buffer.concat([Buffer.alloc(5), abc])),
    tag(82, Buffer.concat([Buffer.alloc(5), catalog])),
  ];
  const bytes = movie(tags, "ZWS");
  await writeFile(path, bytes);
  const inventory = await inspect(path);
  expect(inventory.manifest.root_sha256).toBe(sha256(bytes));
  expect(inventory.occurrences[0]?.format_metadata).toMatchObject({
    signature: "ZWS",
    normalized_sha256: sha256(movie(tags)),
  });
  const [, action, script, library] = inventory.occurrences;
  if (!action || !script || !library) throw new Error("Expected three scripts");
  expect(action.source_location).toBeNull();
  expect(script.source_location).toBeNull();
  expect(action.format_metadata).toMatchObject({
    reconstruction: {
      source: "do {\n  nextFrame();\n} while (again);\nstop();",
    },
  });
  expect(script.format_metadata).toMatchObject({
    abc: {
      methods: [
        { reconstruction: { source: 'default xml namespace = "hello";' } },
        { reconstruction: { source: 'return "hello";' } },
      ],
    },
  });
  expect(library).toMatchObject({
    logical_path: "scripts/3.abc",
    source_location: null,
    format_metadata: {
      kind: "swf-script",
      normalized_payload_offset: movie(tags).indexOf(catalog),
      abc: {
        status: "decoded",
        classes: [
          {
            name: "Catalog",
            base: "Object",
            instance_initializer: 0,
            class_initializer: 1,
            instance_traits: [
              { name: "select", kind: "method", method_index: 3 },
            ],
          },
        ],
        script_initializers: [2],
        script_traits: [[{ kind: "class", name: "Catalog", class_index: 0 }]],
        methods: [
          { method_index: 0, reconstruction: { source: "super();" } },
          { method_index: 1, reconstruction: { status: "inferred" } },
          {
            method_index: 2,
            reconstruction: { source: "class Catalog extends Object" },
          },
          {
            method_index: 3,
            parameters: [{ name: "flag", declared_type: "Boolean" }],
            return_type: "int",
            reconstruction: { source: "return (flag ? 1 : 2);" },
          },
        ],
      },
    },
  });
  const output = join(root, "output");
  await extract(path, output, [
    action.occurrence_id,
    script.occurrence_id,
    library.occurrence_id,
  ]);
  expect((await readFile(join(output, "scripts/1.avm1"))).equals(actions)).toBe(
    true,
  );
  expect((await readFile(join(output, "scripts/2.abc"))).equals(abc)).toBe(
    true,
  );
  expect(
    (await readFile(join(output, library.logical_path))).equals(catalog),
  ).toBe(true);
});

it("decodes a complete AMF packet and leaves adjacent application bytes alone", async () => {
  const root = await createTestTempDirectory("rea-swf-amf-");
  const valid = Buffer.from(
    "00000000000100044c69737400022f31000000020101",
    "hex",
  );
  const path = join(root, "sample.swf");
  const packet = valid.subarray(0, valid.length - 1);
  const newer = Buffer.from("00030000000100000000ffffffff1104ffffffff", "hex");
  const collection = Buffer.from(
    "00030000000100000000ffffffff11110300010e0301ffffffff",
    "hex",
  );
  await writeFile(
    path,
    movie(
      [
        binary(4, valid),
        binary(5, packet),
        binary(6, newer),
        binary(7, collection),
      ],
      "CWS",
    ),
  );
  const inventory = await inspect(path);
  expect(inventory.occurrences[1]?.format_metadata).toMatchObject({
    amf: {
      version: 0,
      messages: [
        {
          target_uri: "List",
          response_uri: "/1",
          values: [{ kind: "boolean", value: true }],
        },
      ],
    },
  });
  expect(inventory.occurrences[2]?.format_metadata).not.toHaveProperty("amf");
  expect(inventory.occurrences[3]?.format_metadata).toMatchObject({
    amf: {
      version: 3,
      messages: [{ values: [{ encoding: 3, kind: "integer", value: -1 }] }],
    },
  });
  expect(inventory.occurrences[4]?.format_metadata).toMatchObject({
    amf: {
      version: 3,
      messages: [
        {
          values: [
            { encoding: 3, kind: "dictionary", value: 1, weak_keys: false },
            { parent: 0, key: 0, kind: "null" },
            { parent: 0, key: 1, kind: "vector-uint", fixed: true, value: 1 },
            { parent: 2, key: 0, kind: "integer", value: 4294967295 },
          ],
        },
      ],
    },
  });
});

it("keeps a JPEG and its compressed opacity plane independently selectable", async () => {
  const root = await createTestTempDirectory("rea-swf-opacity-");
  const path = join(root, "sample.swf");
  const { jpeg } = embeddedImages();
  const opacity = deflateSync(Buffer.of(0, 50, 100, 150, 200, 250));
  const data = movie([tag(90, splitImagePayload(90, jpeg, opacity))]);
  await writeFile(path, data);
  const inventory = await inspect(path);
  const photo = inventory.occurrences.find(
    (entry) => entry.logical_path === "images/1.jpeg",
  );
  const alpha = inventory.occurrences.find(
    (entry) => entry.logical_path === "images/1.alpha.zlib",
  );
  const mask = inventory.occurrences.find(
    (entry) => entry.logical_path === "images/1.alpha.png",
  );
  if (!photo || !alpha || !mask)
    throw new Error("Expected the image, opacity data and mask");
  expect(mask).toMatchObject({
    format_metadata: {
      kind: "swf-image-alpha",
      width: 3,
      height: 2,
      encoding: "png",
      conversion: "png",
      character_id: 37,
    },
    source_location: null,
  });
  expect(photo).toMatchObject({
    logical_path: "images/1.jpeg",
    format_metadata: { tag_code: 90, deblock_raw: 128 },
    source_location: { offset: data.indexOf(jpeg), length: jpeg.length },
  });
  expect(alpha).toMatchObject({
    logical_path: "images/1.alpha.zlib",
    format_metadata: {
      kind: "swf-image-alpha",
      width: 3,
      height: 2,
      encoding: "zlib",
      character_id: 37,
    },
    source_location: {
      offset: data.indexOf(opacity),
      length: opacity.length,
    },
  });
  const output = join(root, "opacity");
  await extract(path, output, [alpha.occurrence_id, mask.occurrence_id]);
  expect(
    (await readFile(join(output, alpha.logical_path))).equals(opacity),
  ).toBe(true);
  const png = await readFile(join(output, mask.logical_path));
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  await expect(
    readFile(join(output, photo.logical_path)),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("exports embedded images and converts lossless bitmaps", async () => {
  const root = await createTestTempDirectory("rea-swf-images-");
  const images = embeddedImages();
  const { tables, scans } = splitJpeg(images.jpeg);
  const unknown = Buffer.of(99, 0, 7, 8);
  const tags = [
    ...Object.values(images).map((bytes, i) =>
      tag(21, Buffer.concat([Buffer.of(20 + i, 0), bytes])),
    ),
    tag(21, unknown),
    tag(
      36,
      Buffer.concat([
        Buffer.of(23, 0, 5, 2, 0, 1, 0),
        deflateSync(Buffer.of(255, 22, 44, 88, 128, 64, 32, 16)),
      ]),
    ),
    tag(8, tables),
    tag(6, Buffer.concat([Buffer.of(24, 0), scans])),
  ];
  for (const signature of ["FWS", "CWS", "ZWS"]) {
    const path = join(root, signature + ".swf");
    const bytes = movie(tags, signature);
    await writeFile(path, bytes);
    const inventory = await inspect(path);
    const output = join(root, signature);
    await extract(path, output);
    const expected = { ...images, bin: unknown };
    expect(inventory.occurrences).toHaveLength(7);
    const assembled = "images/6.jpeg";
    expect(inventory.occurrences[6]).toMatchObject({
      logical_path: assembled,
      format_metadata: {
        kind: "swf-image",
        tag_code: 6,
        character_id: 24,
        conversion: "jpeg",
        image_format: "jpeg",
        width: 3,
        height: 2,
      },
      source_location: null,
    });
    expect((await readFile(join(output, assembled))).equals(images.jpeg)).toBe(
      true,
    );
    const bitmap = "images/5.png";
    expect(inventory.occurrences[5]).toMatchObject({
      logical_path: bitmap,
      format_metadata: {
        kind: "swf-image",
        tag_code: 36,
        bitmap_format: 5,
        conversion: "png",
        image_format: "png",
        width: 2,
        height: 1,
      },
      source_location: null,
    });
    const generated = await readFile(join(output, bitmap));
    expect(generated.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    for (const [i, [ext, data]] of Object.entries(expected).entries()) {
      const name = "images/" + String(i + 1) + "." + ext;
      expect(inventory.occurrences[i + 1]).toMatchObject({
        logical_path: name,
        format_metadata: {
          kind: "swf-image",
          tag_code: 21,
          image_format: ext === "bin" ? null : ext,
        },
        source_location:
          signature === "FWS"
            ? { offset: bytes.indexOf(data), length: data.length }
            : null,
      });
      expect((await readFile(join(output, name))).equals(data)).toBe(true);
    }
  }
});

it("exports generated SVGs separately from unconverted shape data", async () => {
  const root = await createTestTempDirectory("rea-swf-shapes-");
  const unsupported = swfShape(32, { fill: 0x40 });
  unsupported.writeUInt16LE(42, 2);
  const tags = [
    swfShape(83, { curved: true }),
    unsupported,
    morphShape(84),
    morphShape(46, { id: 73, fillType: 0x40 }),
  ];
  for (const signature of ["FWS", "CWS", "ZWS"]) {
    const path = join(root, signature + ".swf");
    await writeFile(path, movie(tags, signature));
    const inventory = await inspect(path);
    expect(inventory.occurrences).toHaveLength(6);
    const find = (name: string) =>
      inventory.occurrences.find((row) => row.logical_path === name);
    const svg = find("shapes/1.svg"),
      raw = find("shapes/2.bin");
    const morphs = [
      "morphs/1.start.svg",
      "morphs/1.end.svg",
      "morphs/2.bin",
    ].map(find);
    expect(morphs).toMatchObject([
      {
        logical_path: "morphs/1.start.svg",
        source_location: null,
        format_metadata: {
          kind: "swf-shape",
          morph_endpoint: "start",
          conversion: "svg",
          tag_code: 84,
        },
      },
      {
        logical_path: "morphs/1.end.svg",
        source_location: null,
        format_metadata: {
          kind: "swf-shape",
          morph_endpoint: "end",
          conversion: "svg",
          tag_code: 84,
        },
      },
      {
        logical_path: "morphs/2.bin",
        source_location:
          signature === "FWS" ? { length: tags[3]!.length - 6 } : null,
        format_metadata: {
          kind: "swf-shape",
          conversion: "unsupported",
          tag_code: 46,
        },
      },
    ]);
    if (signature === "FWS") {
      const limits = { swf: { tag_count: 5 } };
      const fallback = await inspect(path, limits);
      for (const name of ["shapes/1.bin", "morphs/1.bin"]) {
        expect(
          fallback.occurrences.find((row) => row.logical_path === name),
        ).toMatchObject({
          format_metadata: {
            conversion: "limited",
            conversion_limits: [
              {
                parameter: "artifact_limits.swf.tag_count",
                effective: 5,
                required_at_least: 6,
              },
            ],
          },
        });
      }
    }
    expect(svg).toMatchObject({
      logical_path: "shapes/1.svg",
      source_location: null,
      format_metadata: {
        kind: "swf-shape",
        tag_code: 83,
        character_id: 41,
        conversion: "svg",
      },
    });
    expect(raw).toMatchObject({
      logical_path: "shapes/2.bin",
      source_location:
        signature === "FWS" ? { length: unsupported.length - 2 } : null,
      format_metadata: {
        kind: "swf-shape",
        conversion: "unsupported",
        character_id: 42,
      },
    });
    const output = join(root, signature);
    await extract(path, output);
    expect(
      await readFile(join(output, "morphs/1.start.svg"), "utf8"),
    ).toContain("M40 40L840 40");
    expect(await readFile(join(output, "morphs/1.end.svg"), "utf8")).toContain(
      "M160 80Q460 20",
    );
    expect(
      (await readFile(join(output, "morphs/2.bin"))).equals(
        tags[3]!.subarray(6),
      ),
    ).toBe(true);
    const text = await readFile(join(output, "shapes/1.svg"), "utf8");
    expect(text).toContain("Q500 -100 1000 0");
    expect(
      (await readFile(join(output, "shapes/2.bin"))).equals(
        unsupported.subarray(2),
      ),
    ).toBe(true);
  }
});

it("extracts the declared MP3 bytes without the signed SWF seek count", async () => {
  const root = await createTestTempDirectory("rea-swf-audio-");
  const frames = Buffer.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3]);
  const tags = [
    tag(
      14,
      Buffer.concat([
        Buffer.from([42, 0, 0x2f, 0x80, 4, 0, 0, 0xfc, 0xff]),
        frames,
      ]),
    ),
    tag(12, Buffer.of(7, 0)),
    tag(14, Buffer.of(43, 0, 0x38, 3, 0, 0, 0, 0, 128, 255)),
  ];
  for (const signature of ["FWS", "CWS", "ZWS"]) {
    const path = join(root, signature + ".swf");
    const bytes = movie(tags, signature);
    await writeFile(path, bytes);
    const inventory = await inspect(path);
    const entry = inventory.occurrences.find(
      (row) => row.logical_path === "audio/42.mp3",
    );
    expect(entry).toMatchObject({
      source_location:
        signature === "FWS" ? { offset: 27, length: frames.length } : null,
      format_metadata: {
        kind: "swf-sound",
        character_id: 42,
        normalized_tag_offset: 16,
        normalized_payload_offset: 27,
        sound_format: 2,
        sample_count: 1152,
        seek_samples: -4,
      },
    });
    expect(inventory.occurrences.map((row) => row.logical_path)).toContain(
      "scripts/1.avm1",
    );
    const wave = inventory.occurrences.find(
      (row) => row.logical_path === "audio/43.wav",
    );
    expect(wave).toMatchObject({
      source_location: null,
      format_metadata: { wave_rate_hz: 22050 },
    });
    if (!entry || !wave) throw new Error("Missing sound");
    if (signature === "FWS") {
      const limits = { expanded_bytes: 47 };
      const fallback = await inspect(path, limits);
      const raw = fallback.occurrences.find(
        (row) => row.logical_path === "audio/43.bin",
      );
      expect(raw).toMatchObject({
        source_location: { length: 3 },
        format_metadata: {
          kind: "swf-sound",
          conversion_limits: [
            {
              parameter: "artifact_limits.expanded_bytes",
              effective: 47,
              required_at_least: 48,
            },
          ],
        },
      });
    }
    const output = join(root, signature);
    await extract(path, output, [entry.occurrence_id, wave.occurrence_id]);
    const wavBytes = await readFile(join(output, wave.logical_path));
    expect(wavBytes.toString("ascii", 0, 4)).toBe("RIFF");
    expect([...wavBytes.subarray(44)]).toEqual([0, 128, 255, 0]);
    expect(
      (await readFile(join(output, entry.logical_path))).equals(frames),
    ).toBe(true);
  }
});

it("extracts stored stream blocks on the movie and sprite timelines", async () => {
  const root = await createTestTempDirectory("rea-swf-blocks-");
  const frames = Buffer.of(0xff, 0xfb, 0x50, 0x64);
  const tags = [
    tag(45, Buffer.of(0xe, 0x2e, 0x80, 4, 0xfb, 0xff)),
    tag(19, Buffer.concat([Buffer.of(0x80, 4, 0xfb, 0xff), frames])),
    tag(
      39,
      Buffer.concat([
        Buffer.of(7, 0, 2, 0),
        tag(18, Buffer.of(0xe, 0x1e, 8, 0)),
        tag(1),
        tag(19, Buffer.of(0x40, 0x80)),
        tag(1),
        tag(0),
      ]),
    ),
    tag(1),
    tag(45, Buffer.of(0xe, 0x3a, 1, 0)),
    tag(19, Buffer.of(0, 0x80)),
    tag(1),
    tag(19, Buffer.of(0xff, 0x7f)),
    tag(1),
    tag(45, Buffer.of(0xe, 0x1e, 8, 0)),
    tag(19, Buffer.of(0x80, 0, 0x40)),
    tag(1),
    tag(19, Buffer.of(0xc0, 0, 0, 0x78)),
    tag(1),
  ];
  for (const signature of ["FWS", "CWS", "ZWS"]) {
    const path = join(root, signature + ".swf");
    await writeFile(path, movie(tags, signature));
    const inventory = await inspect(path);
    const first = inventory.occurrences.find(
      (row) => row.logical_path === "audio/streams/1/1.bin",
    );
    const second = inventory.occurrences.find(
      (row) => row.logical_path === "audio/streams/2/2.bin",
    );
    expect(first).toMatchObject({
      source_location: signature === "FWS" ? { offset: 30, length: 4 } : null,
      format_metadata: {
        kind: "swf-sound-block",
        sprite_id: null,
        frame: 1,
        seek_samples: -5,
        sample_count: 1152,
      },
    });
    expect(second).toMatchObject({
      format_metadata: {
        sprite_id: 7,
        frame: 2,
        sound_format: 1,
        seek_samples: null,
      },
    });
    const track = inventory.occurrences.find(
      (row) => row.logical_path === "audio/streams/1.mp3",
    );
    expect(track).toMatchObject({
      source_location: null,
      format_metadata: {
        kind: "swf-sound-stream",
        sample_count: 1152,
        latency_seek: -5,
        block_count: 1,
      },
    });
    const pcm = inventory.occurrences.find(
      (row) => row.logical_path === "audio/streams/3.wav",
    );
    expect(pcm).toMatchObject({
      source_location: null,
      format_metadata: {
        kind: "swf-sound-stream",
        sample_count: 2,
        wave_rate_hz: 22050,
        block_count: 2,
        latency_seek: null,
        first_frame: 2,
        last_frame: 3,
      },
    });
    const adpcm = inventory.occurrences.find(
      (row) => row.logical_path === "audio/streams/4.wav",
    );
    expect(adpcm).toMatchObject({
      source_location: null,
      format_metadata: {
        kind: "swf-sound-stream",
        sound_format: 1,
        sample_count: 3,
        block_count: 2,
        wave_rate_hz: 44100,
      },
    });
    if (!first || !second || !track || !pcm || !adpcm)
      throw new Error("Missing stream blocks");
    const output = join(root, signature);
    await extract(path, output, [
      first.occurrence_id,
      second.occurrence_id,
      track.occurrence_id,
      pcm.occurrence_id,
      adpcm.occurrence_id,
    ]);
    expect(
      (await readFile(join(output, first.logical_path))).equals(frames),
    ).toBe(true);
    expect(
      (await readFile(join(output, track.logical_path))).equals(frames),
    ).toBe(true);
    const compressed = await readFile(join(output, adpcm.logical_path));
    expect([...compressed.subarray(44)]).toEqual([1, 0, 0, 0, 11, 0]);
    const wave = await readFile(join(output, pcm.logical_path));
    expect(wave.toString("ascii", 0, 4)).toBe("RIFF");
    expect([...wave.subarray(44)]).toEqual([0, 128, 255, 127]);
    if (signature === "FWS") {
      const limits = { expanded_bytes: frames.length - 1 };
      const fallback = await inspect(path, limits);
      expect(
        fallback.occurrences.some(
          (row) => row.logical_path === track.logical_path,
        ),
      ).toBe(false);
      expect(
        fallback.occurrences.find(
          (row) => row.logical_path === first.logical_path,
        ),
      ).toMatchObject({
        source_location: first.source_location,
        format_metadata: {
          kind: "swf-sound-block",
          conversion_limits: [
            {
              parameter: "artifact_limits.expanded_bytes",
              effective: 3,
              required_at_least: 4,
            },
          ],
        },
      });
    }
    expect([...(await readFile(join(output, second.logical_path)))]).toEqual([
      64, 128,
    ]);
  }
});

it("preserves a short MP3 block and the following script when coverage is unknown", async () => {
  const root = await createTestTempDirectory("rea-swf-short-block-");
  const path = join(root, "short.swf");
  await writeFile(
    path,
    movie([
      tag(18, Buffer.of(14, 0x2f, 1, 0, 0, 0)),
      tag(19, Buffer.of(42, 0, 255)),
      tag(12, Buffer.of(7, 0)),
      binary(3, Buffer.of(9)),
    ]),
  );
  const { limitations, coverage, occurrences } =
    await scanArtifactInventory(path);
  expect(limitations).toContain(
    "An SWF MP3 block has an incomplete sample or seek count. Its full payload is exposed as stored.",
  );
  expect(coverage.status).toBe("unknown");
  expect(occurrences.map((entry) => entry.logical_path)).not.toContain(
    "audio/streams/1.mp3",
  );
  expect(
    occurrences.find((entry) => entry.logical_path === "audio/streams/1/1.bin"),
  ).toMatchObject({
    source_location: { offset: 26, length: 3 },
    format_metadata: { sample_count: 42, seek_samples: null },
  });
  const output = join(root, "local");
  await extract(path, output);

  expect([...(await readFile(join(output, "audio/streams/1/1.bin")))]).toEqual([
    42, 0, 255,
  ]);
  expect([...(await readFile(join(output, "scripts/1.avm1")))]).toEqual([7, 0]);
  expect([...(await readFile(join(output, "binary-data/3.bin")))]).toEqual([9]);
});

it("extracts payloads from a movie with bytes appended after it", async () => {
  const root = await createTestTempDirectory("rea-swf-appended-");
  const payload = Buffer.from("plain data");
  const bytes = movie([binary(3, payload)], "CWS");
  const path = join(root, "appended.swf");
  await writeFile(path, Buffer.concat([bytes, Buffer.from("PK")]));

  const inventory = await scanArtifactInventory(path);
  expect(inventory).toMatchObject({
    coverage: { status: "unknown" },
    occurrences: [{ logical_path: "." }, { logical_path: "binary-data/3.bin" }],
  });
  expect(inventory.limitations).toContain(
    `2 byte(s) after the SWF movie, starting at offset ${String(bytes.length)}, were not exposed as entries.`,
  );

  const output = join(root, "extracted");
  await extract(path, output);
  expect(
    (await readFile(join(output, "binary-data/3.bin"))).equals(payload),
  ).toBe(true);
});

it("refuses truncated ZWS input, broken framing and excessive SWF sizes", async () => {
  const root = await createTestTempDirectory("rea-swf-refusal-");
  const valid = movie([], "CWS");
  const aboveDefault = Buffer.from(valid);
  aboveDefault.writeUInt32LE(64 * 1024 * 1024 + 1, 4);
  const shortLength = movie([tag(12, Buffer.from([7, 0]))]);
  shortLength.writeUInt32LE(shortLength.length - 3, 4);
  for (const [bytes, expected, limits] of [
    [movie([], "ZWS").subarray(0, -1), { reason: "truncated" }],
    [shortLength, { reason: "malformed" }],
    [movie([tag(87, Buffer.from([1, 0]))]), { reason: "malformed" }],
    [
      aboveDefault,
      {
        reason: "limit",
        readerLimit: {
          parameter: "artifact_limits.swf.movie_bytes",
          effective_value: 64 * 1024 * 1024,
          required_value: 64 * 1024 * 1024 + 1,
        },
      },
    ],
    [
      valid,
      {
        reason: "limit",
        readerLimit: {
          parameter: "artifact_limits.expanded_bytes",
          effective_value: 1,
        },
      },
      { expanded_bytes: 1 },
    ],
  ] as const) {
    const path = join(root, "movie.swf");
    await writeFile(path, bytes);
    await expect(inspect(path, limits)).rejects.toMatchObject(expected);
  }
});

it.each([
  {
    field: "binary_data_count",
    tags: [binary(1, Buffer.from("A")), binary(2, Buffer.from("B"))],
    exact: 2,
  },
  {
    field: "symbol_bytes",
    tags: [
      tag(76, Buffer.from("\x01\0\x01\0A\0")),
      tag(82, Buffer.from("\0\0\0\0Ω\0\x10\0.\0")),
    ],
    exact: 8,
  },
  {
    field: "symbol_bytes",
    tags: [
      tag(76, Buffer.from("\x01\0\x01\0A\0")),
      tag(76, Buffer.from("\x01\0\x02\0B\0")),
    ],
    exact: 12,
  },
] as const)(
  "admits SWF at the exact $field limit and refuses one unit below it",
  async ({ field, tags, exact }) => {
    const root = await createTestTempDirectory("rea-swf-boundary-");
    const path = join(root, "movie.swf");
    await writeFile(path, movie(tags));
    const refused = await inspect(path, {
      swf: { [field]: exact - 1 },
    }).catch((cause: unknown) => cause);
    expect(refused).toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: `artifact_limits.swf.${field}`,
        effective_value: exact - 1,
        applies_at: "next_operation",
      },
    });
    expect(refused).not.toHaveProperty("readerLimit.required_value");
    const recovered = await inspect(path, { swf: { [field]: exact } });
    expect(recovered.effective_limits?.swf?.[field]).toBe(exact);
  },
);

it("extracts button, sprite frame and clip actions from a compressed movie", async () => {
  const root = await createTestTempDirectory("rea-swf-button-");
  const path = join(root, "button.swf");
  const actions = Buffer.from([7, 0]);
  const button = Buffer.concat([
    Buffer.from([2, 0, 0, 10, 0, 1, 9, 0, 1, 0, 0, 0, 0, 0, 0, 8, 0]),
    actions,
  ]);
  const play = Buffer.of(6, 0);
  const sprite = Buffer.concat([
    Buffer.of(23, 0, 2, 0),
    tag(1),
    tag(12, play),
    tag(
      26,
      Buffer.of(
        0x82,
        4,
        0,
        23,
        0,
        0,
        0,
        0,
        0,
        2,
        0,
        0,
        0,
        2,
        0,
        3,
        0,
        0,
        0,
        13,
        4,
        0,
        0,
        0,
        0,
        0,
      ),
    ),
    tag(1),
    tag(0),
  ]);
  await writeFile(path, movie([tag(34, button), tag(39, sprite)], "CWS"));
  const inventory = await inspect(path);
  const handler = inventory.occurrences[1]!;
  const nested = inventory.occurrences[2]!;
  const clip = inventory.occurrences[3]!;
  expect(clip).toMatchObject({
    logical_path: "scripts/3.avm1",
    source_location: null,
    format_metadata: {
      timeline: { sprite_id: 23, frame: 2 },
      clip: { depth: 4, key_code: 13, events: ["keyPress"] },
      handler_header: 'on (keyPress "<Enter>")',
      reconstruction: { source: "nextFrame();" },
    },
  });
  expect(nested).toMatchObject({
    logical_path: "scripts/2.avm1",
    source_location: null,
    format_metadata: {
      timeline: { sprite_id: 23, frame: 2 },
      reconstruction: { source: "play();" },
    },
  });
  expect(handler).toMatchObject({
    logical_path: "scripts/1.avm1",
    source_location: null,
    format_metadata: {
      button: { character_id: 2, events: ["release"] },
      handler_header: "on (release)",
      reconstruction: { source: "stop();" },
    },
  });
  const output = join(root, "output");
  await extract(path, output, [
    handler.occurrence_id,
    nested.occurrence_id,
    clip.occurrence_id,
  ]);
  for (const [row, data] of [
    [handler, actions],
    [nested, play],
    [clip, Buffer.of(4, 0)],
  ] as const)
    expect((await readFile(join(output, row.logical_path))).equals(data)).toBe(
      true,
    );
});
