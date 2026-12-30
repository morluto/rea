import { expect, it } from "vitest";
import { swfMovie, swfTag } from "../../tests/fixtures/swfMovie.js";
import { DEFAULT_SWF_READER_LIMITS } from "./artifactReaderLimits.js";
import { swfScriptMetadataSchema } from "./formatMetadata/swfMetadata.js";
import { createSwfDecoder } from "./swfMovie.js";

const decode = (bytes: Buffer) => {
  const decoder = createSwfDecoder(bytes.length, DEFAULT_SWF_READER_LIMITS);
  if (!decoder.ok) return decoder;
  const written = decoder.value.write(bytes);
  if (!written.ok) return written;
  const result = decoder.value.finish();
  if (!result.ok) return result;
  if (!("scripts" in result.value)) throw new Error("Expected synchronous SWF");
  return { ok: true, value: result.value } as const;
};
const flag = [0, 0, 2, 0];
const handler = [0, 0, ...flag, ...flag, 3, 0, 0, 0, 65, 7, 0, 0, 0, 0, 0];
const plain = [0x82, 0, 9, 0, 23, 0];
const movie = (bytes: number[], version = 13, code = 70) => {
  const file = swfMovie([swfTag(code, Buffer.from(bytes))]);
  file[3] = version;
  return file;
};
const pad = (n: number) => Array<number>(n).fill(0xa5);

const black = [0, 0, 0, 255];
const white = [255, 255, 255, 255];
const fixed = (whole: number) => [0, 0, whole, 0];
const blur = [...fixed(4), ...fixed(3)];
const angle = fixed(1);
const distance = fixed(2);
const strength = [0, 1];
const compositeAndOnePass = 0x21;
const shadow = [
  ...blur,
  ...angle,
  ...distance,
  ...strength,
  compositeAndOnePass,
];
const glow = [2, ...black, ...blur, ...strength, compositeAndOnePass];
const gradientGlow = [4, 2, ...black, ...white, 0, 255, ...shadow];

it.each([
  [0, ...black, ...shadow],
  [1, ...blur, 8],
  glow,
  [3, ...black, ...white, ...shadow],
  gradientGlow,
  [5, 3, 2, ...pad(37)],
  [6, ...pad(80)],
  [7, 3, ...black, ...white, ...black, 0, 128, 255, ...shadow],
])(
  "skips the complete filter of type %i before reading a handler",
  (type, ...fields) => {
    const file = movie([0x82, 1, 9, 0, 23, 0, 1, type, ...fields, ...handler]);
    const result = decode(file);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.scripts).toHaveLength(1);
    const script = result.value.scripts[0]!;
    expect(script.metadata).toMatchObject({
      tag_code: 70,
      clip: { depth: 9, character_id: 23, key_code: 65, events: ["keyPress"] },
      reconstruction: { source: "stop();" },
    });
    expect(swfScriptMetadataSchema.parse(script.metadata)).toEqual(
      script.metadata,
    );
    expect(script.bytes).toEqual(Buffer.of(7, 0));
    expect(script.metadata.normalized_payload_offset).toBe(file.length - 8);
  },
);

it.each([70, 94])(
  "reads the key handler after the bitmap cache byte in tag %i",
  (code) => {
    for (const cache of [0, 1, 2, 255]) {
      const file = movie(
        [0x82, 0x26, 9, 0, 23, 0, 14, cache, 1, ...handler],
        19,
        code,
      );
      const result = decode(file);
      if (!result.ok)
        throw new Error(`BitmapCache ${cache}: ${result.error.message}`);
      expect(result.value.scripts).toHaveLength(1);
      const script = result.value.scripts[0]!;
      expect(script.metadata).toMatchObject({
        tag_code: code,
        normalized_payload_offset: file.length - 8,
        clip: { key_code: 65, events: ["keyPress"] },
        reconstruction: { source: "stop();" },
      });
      expect(script.bytes).toEqual(Buffer.of(7, 0));
    }
  },
);

it("reads class, display, multiple filter and compositing fields in a sprite", () => {
  const data = Buffer.from([
    0xfe,
    0x6f,
    9,
    0,
    67,
    0,
    23,
    0,
    0,
    0,
    11,
    0,
    65,
    0,
    6,
    0,
    2,
    1,
    ...blur,
    8,
    ...glow,
    14,
    1,
    1,
    1,
    2,
    3,
    4,
    ...handler,
  ]);
  const sprite = Buffer.concat([
    Buffer.of(5, 0, 1, 0),
    swfTag(70, data),
    swfTag(1),
    swfTag(0),
  ]);
  expect(decode(swfMovie([swfTag(39, sprite)], "CWS"))).toMatchObject({
    ok: true,
    value: {
      scripts: [
        {
          metadata: {
            tag_code: 70,
            timeline: { sprite_id: 5, frame: 1 },
            clip: { depth: 9, character_id: 23, key_code: 65 },
          },
        },
      ],
    },
  });
});

it("reads a class-only placement and a move without inventing a character ID", () => {
  for (const head of [
    [0x80, 8, 9, 0, 67, 0],
    [0x81, 0, 9, 0],
  ]) {
    expect(decode(movie([...head, ...handler]))).toMatchObject({
      ok: true,
      value: {
        scripts: [{ metadata: { clip: { depth: 9, character_id: null } } }],
      },
    });
  }
});

it("uses the character ID for an image from the same movie", () => {
  expect(decode(movie([0x82, 16, 9, 0, 23, 0, ...handler]))).toMatchObject({
    ok: true,
    value: { scripts: [{ metadata: { clip: { character_id: 23 } } }] },
  });
});

it("reads the implicit class name of an image without a character ID", () => {
  const result = decode(
    movie([0x80, 0x10, 9, 0, ...Buffer.from("Movie\0"), ...handler]),
  );
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.scripts[0]!.metadata).toMatchObject({
    tag_code: 70,
    clip: { depth: 9, character_id: null, key_code: 65, events: ["keyPress"] },
    reconstruction: { source: "stop();" },
  });
});

it("extracts only the PlaceObject4 handler after the image class", () => {
  const tail = [6, 5, 65, 66];
  const file = movie(
    [0x80, 0x10, 9, 0, ...Buffer.from("Movie\0"), ...handler, ...tail],
    19,
    94,
  );
  const result = decode(file);
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.scripts).toHaveLength(1);
  const script = result.value.scripts[0]!;
  expect(script.metadata).toMatchObject({
    tag_code: 94,
    clip: { character_id: null, key_code: 65, events: ["keyPress"] },
    normalized_payload_offset: file.length - tail.length - 8,
  });
  expect(script.bytes).toEqual(Buffer.of(7, 0));
});

it("reads the explicit class before the character ID when both are present", () => {
  const file = movie([0x82, 0x18, 9, 0, 67, 0, 23, 0, ...handler]);
  expect(decode(file)).toMatchObject({
    ok: true,
    value: {
      scripts: [{ metadata: { clip: { character_id: 23, key_code: 65 } } }],
    },
  });
});

it("keeps PlaceObject4 data after the action terminator out of the script", () => {
  for (const tail of [[], [6, 5, 65, 66]]) {
    const result = decode(movie([...plain, ...handler, ...tail], 19, 94));
    expect(result).toMatchObject({
      ok: true,
      value: {
        scripts: [
          {
            metadata: { tag_code: 94, clip: { key_code: 65 } },
            bytes: Buffer.of(7, 0),
          },
        ],
      },
    });
  }
});

it.each([
  [[...plain, ...handler], 7, 70],
  [[...plain, ...handler], 18, 94],
  [[0x82, 32, 9, 0, 23, 0, 1, ...handler], 10, 70],
  [[0x82, 128, 9, 0, 23, 0, ...handler], 13, 70],
  [[0x82, 1, 9, 0, 23, 0, 1, 8, ...handler], 13, 70],
  [[0x82, 1, 9, 0, 23, 0, 1, ...glow.slice(0, -1), ...handler], 19, 94],
  [[0x82, 1, 9, 0, 23, 0, 1, ...gradientGlow.slice(0, -1), ...handler], 13, 70],
  [[0x82, 1, 9, 0, 23, 0, 1, 4, 255, ...handler], 13, 70],
  [[0x82, 1, 9, 0, 23, 0, 1, 5, 255, 255, ...handler], 13, 70],
  [[0x82, 1, 9, 0, 23, 0, 1, 6, ...handler], 13, 70],
  [[0x82, 8, 9, 0, 65, 66], 13, 70],
  [[0x80, 16, 9, 0, 65, 66], 13, 70],
  [[0x80, 16, 9, 0, 65, 0, ...handler.slice(0, -1)], 19, 94],
  [[0x82, 2, 9, 0, 23, 0, 15, ...handler], 13, 70],
  [[0x82, 4, 9, 0, 23, 0, ...handler], 8, 70],
  [[0x82, 4, 9, 0, 23, 0, ...handler], 19, 94],
  [[0x82, 32, 9, 0, 23, 0, 2, ...handler], 13, 70],
  [[...plain, ...handler, 6, 1], 13, 70],
  [[...plain, ...handler.slice(0, -1)], 19, 94],
] satisfies [number[], number, number][])(
  "rejects broken framing at placement %#",
  (bytes, version, code) => {
    expect(decode(movie(bytes, version, code))).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
  },
);

it("leaves unrelated placements alone", () => {
  for (const code of [70, 94])
    expect(decode(movie([2, 0, 9, 0, 23, 0], 19, code))).toMatchObject({
      ok: true,
      value: { scripts: [] },
    });
});
