import { expect, it } from "vitest";
import { deflateSync, inflateSync } from "node:zlib";
import { swfMovie, swfTag } from "../../tests/fixtures/swfMovie.js";
import { DEFAULT_SWF_READER_LIMITS } from "./artifactReaderLimits.js";
import { formatMetadataDeclaration } from "./artifactFormatMetadata.js";
import { createPngChunkReader, readPngHeaderDimensions } from "./pngHeader.js";
import { createSwfDecoder } from "./swfMovie.js";

const payload = (raw: Buffer, width = 2, height = 2, format = 5) => {
  const header = Buffer.alloc(7);
  header.writeUInt16LE(17);
  header[2] = format;
  header.writeUInt16LE(width, 3);
  header.writeUInt16LE(height, 5);
  return Buffer.concat([header, deflateSync(raw)]);
};

const images = (tags: Buffer[], expanded?: number, signature = "FWS") => {
  const movie = swfMovie(tags, signature);
  const decoder = createSwfDecoder(
    movie.length,
    DEFAULT_SWF_READER_LIMITS,
    expanded,
  );
  if (!decoder.ok) throw new Error(decoder.error.message);
  const written = decoder.value.write(movie);
  if (!written.ok) throw new Error(written.error.message);
  const result = decoder.value.finish();
  if (!result.ok) throw new Error(result.error.message);
  if ("lzma" in result.value) throw new Error("Expected a complete movie");
  return result.value.images;
};

const pngRows = (bytes: Buffer, colorType: number) => {
  const chunk = createPngChunkReader(bytes);
  const pixels = chunk(33);
  if (!pixels.ok) throw new Error(pixels.error);
  expect(pixels.value.type).toBe("IDAT");
  expect(bytes.subarray(24, 26)).toEqual(Buffer.of(8, colorType));
  return inflateSync(pixels.value.data);
};
const opaque = Buffer.of(
  0,
  10,
  20,
  30,
  0,
  40,
  50,
  60,
  0,
  70,
  80,
  90,
  0,
  100,
  110,
  120,
);
const alpha = Buffer.of(
  255,
  12,
  34,
  56,
  128,
  64,
  32,
  128,
  0,
  0,
  0,
  0,
  34,
  1,
  2,
  33,
);

it.each(["FWS", "CWS"])(
  "exports direct RGB and straight RGBA in tag order from %s",
  (signature) => {
    const a = payload(opaque);
    const b = payload(alpha);
    const tags = [swfTag(20, a), swfTag(36, b)];
    const entries = images(tags, undefined, signature);
    expect(entries).toHaveLength(2);
    const [rgb, rgba] = entries;
    const origin = swfMovie(tags);
    for (const [index, item] of entries.entries()) {
      expect(item.metadata).toMatchObject({
        kind: "swf-image",
        character_id: 17,
        tag_code: index === 0 ? 20 : 36,
        bitmap_format: 5,
        image_format: "png",
        conversion: "png",
        width: 2,
        height: 2,
        normalized_payload_offset: origin.indexOf(index === 0 ? a : b) + 7,
      });
      expect(readPngHeaderDimensions(item.bytes)).toEqual({
        width: 2,
        height: 2,
      });
      expect(formatMetadataDeclaration(item.metadata)).not.toEqual(
        formatMetadataDeclaration({ ...item.metadata, bitmap_format: 3 }),
      );
    }
    expect(pngRows(rgb!.bytes, 2)).toEqual(
      Buffer.of(0, 10, 20, 30, 40, 50, 60, 0, 70, 80, 90, 100, 110, 120),
    );
    expect(pngRows(rgba!.bytes, 6)).toEqual(
      Buffer.of(
        0,
        12,
        34,
        56,
        255,
        128,
        64,
        255,
        128,
        0,
        0,
        0,
        0,
        0,
        8,
        15,
        248,
        34,
      ),
    );
  },
);

it("keeps the reserved PIX24 byte on tag 20 format 5 pixels", () => {
  const raw = payload(Buffer.of(0, 10, 20, 30), 1, 1);
  const cut = payload(Buffer.of(0, 10, 20), 1, 1);
  const [valid, truncated] = images([swfTag(20, raw), swfTag(20, cut)]);
  expect(valid?.metadata).toMatchObject({
    bitmap_format: 5,
    conversion: "png",
    image_format: "png",
  });
  expect(pngRows(valid!.bytes, 2)).toEqual(Buffer.of(0, 10, 20, 30));
  expect(truncated?.metadata).toMatchObject({
    bitmap_format: 5,
    conversion: "malformed",
    image_format: null,
  });
  expect(truncated?.bytes).toEqual(cut);
});

it.each([20, 36])(
  "retains a readable ID when tag %i ends before the bitmap format",
  (code) => {
    const [short, zero] = images([
      swfTag(code, Buffer.of(7, 0)),
      swfTag(code, Buffer.of(7, 0, 0)),
    ]);
    expect(formatMetadataDeclaration(short!.metadata)).toEqual({
      kind: "swf-image",
      facts: { tag_code: code, character_id: 7, bitmap_format: null },
      unreadable: ["bitmap_format"],
    });
    expect(formatMetadataDeclaration(zero!.metadata)).toEqual({
      kind: "swf-image",
      facts: { tag_code: code, character_id: 7, bitmap_format: 0 },
      unreadable: [],
    });
  },
);

it.each([
  [20, Buffer.alloc(6), "malformed"],
  [36, payload(opaque, 0), "malformed"],
  [36, payload(Buffer.of(127, 128, 0, 0), 1, 1), "malformed"],
  [36, payload(Buffer.of(0, 0, 0, 1), 1, 1), "malformed"],
  [36, payload(alpha.subarray(1)), "malformed"],
  [20, payload(Buffer.alloc(17)), "malformed"],
  [20, payload(opaque).subarray(0, -1), "malformed"],
  [36, Buffer.concat([payload(alpha), Buffer.of(3)]), "malformed"],
  [36, payload(opaque, 2, 2, 4), "unsupported"],
  [20, payload(opaque, 2, 2, 6), "unsupported"],
] as const)(
  "preserves a nonconvertible tag %i intact %#",
  (code, raw, conversion) => {
    const entry = images([swfTag(code, raw)])[0];
    expect(entry?.metadata).toMatchObject({
      tag_code: code,
      conversion,
      image_format: null,
      normalized_payload_offset: 18,
    });
    expect(entry?.bytes).toEqual(raw);
  },
);

it("bounds the advertised size before inflating compressed pixels", () => {
  const raw = payload(opaque, 65535, 65535);
  const entry = images([swfTag(20, raw)], 220)[0]!;
  expect(entry.metadata).toMatchObject({
    conversion: "limited",
    conversion_limits: [
      {
        parameter: "artifact_limits.swf.movie_bytes",
        effective: DEFAULT_SWF_READER_LIMITS.movie_bytes,
        required_at_least: 65535 ** 2 * 4,
      },
      {
        parameter: "artifact_limits.expanded_bytes",
        effective: 220,
        required_at_least: 65535 ** 2 * 4,
      },
    ],
  });
  expect(entry.bytes).toEqual(raw);
});

it("shares one decoded and encoded byte allowance across images", () => {
  const raw = payload(alpha);
  const tag = swfTag(36, raw);
  const png = images([tag])[0]!.bytes;
  const size = alpha.length + 18 + png.length;
  const [first, last] = images([tag, tag], 2 * size - 1);
  expect(first?.bytes).toEqual(png);
  expect(last?.bytes).toEqual(raw);
  expect(last?.metadata).toMatchObject({
    conversion: "limited",
    conversion_limits: [
      {
        parameter: "artifact_limits.expanded_bytes",
        effective: 2 * size - 1,
        required_at_least: 2 * size,
      },
    ],
  });
  expect(images([tag, tag], 2 * size)[1]?.bytes).toEqual(png);
});

it.each(["FWS", "CWS"])(
  "preserves room for a smaller bitmap after a PNG exceeds its limit in %s",
  (signature) => {
    const pixels = Buffer.from(
      Array.from({ length: 8 * 8 * 4 }, (_, i) => (i % 4 === 0 ? 0 : i)),
    );
    const large = payload(pixels, 8, 8);
    large.writeUInt16LE(18);
    const small = swfTag(36, payload(alpha));
    const png = images([small])[0]!.bytes;
    const tags = [swfTag(20, large), small];
    const inflated = signature === "FWS" ? 0 : swfMovie(tags).length - 8;
    const largeRows = 8 * (8 * 3 + 1);
    const smallRows = 2 * (2 * 4 + 1);
    const effective =
      inflated +
      pixels.length +
      largeRows +
      alpha.length +
      smallRows +
      png.length;
    const [limited, converted] = images(tags, effective, signature);
    expect(limited?.bytes).toEqual(large);
    expect(limited?.metadata).toMatchObject({
      conversion: "limited",
      conversion_limits: [
        {
          parameter: "artifact_limits.expanded_bytes",
          effective,
          required_at_least: effective + 1,
        },
      ],
    });
    expect(converted?.bytes).toEqual(png);
    expect(images(tags, effective - 1, signature)[1]?.metadata.conversion).toBe(
      "limited",
    );
  },
);

const indexed = (
  palette: Buffer,
  rows: Buffer,
  width: number,
  height: number,
  colors: number,
) => {
  const block = payload(Buffer.concat([palette, rows]), width, height, 3);
  return Buffer.concat([
    block.subarray(0, 7),
    Buffer.of(colors - 1),
    block.subarray(7),
  ]);
};

it.each([20, 36] as const)(
  "uses tag %i palette entries and skips each row's own padding",
  (code) => {
    const rgb = Buffer.of(14, 33, 110, 240, 250, 20);
    const rgba = Buffer.of(14, 33, 110, 255, 120, 0, 90, 128);
    const indices = Buffer.of(0, 1, 0, 255, 1, 0, 1, 84);
    const raw = indexed(code === 20 ? rgb : rgba, indices, 3, 2, 2);
    const entry = images([swfTag(code, raw)])[0]!;
    expect(entry.metadata).toMatchObject({
      tag_code: code,
      bitmap_format: 3,
      width: 3,
      height: 2,
      conversion: "png",
      normalized_payload_offset: 26,
    });
    const dark = code === 20 ? rgb.subarray(0, 3) : rgba.subarray(0, 4);
    const light = code === 20 ? rgb.subarray(3) : Buffer.of(239, 0, 179, 128);
    const filter = Buffer.of(0);
    const expected = Buffer.concat([
      filter,
      dark,
      light,
      dark,
      filter,
      light,
      dark,
      light,
    ]);
    expect(pngRows(entry.bytes, code === 20 ? 2 : 6).equals(expected)).toBe(
      true,
    );
  },
);

it.each([1, 2, 3, 4, 5])(
  "handles an indexed width of %i with one palette entry",
  (width) => {
    const aligned = Math.ceil(width / 4) * 4;
    const indices = Buffer.alloc(2 * aligned);
    const tag = swfTag(20, indexed(Buffer.of(1, 2, 3), indices, width, 2, 1));
    const entry = images([tag])[0]!;
    const row = Buffer.alloc(1 + 3 * width);
    row.fill(Buffer.of(1, 2, 3), 1);
    expect(pngRows(entry.bytes, 2).equals(Buffer.concat([row, row]))).toBe(
      true,
    );
  },
);

it("uses index 255 when the size byte represents 256 colors", () => {
  const palette = Buffer.alloc(256 * 4);
  palette.set([7, 10, 29, 255], 255 * 4);
  const raw = indexed(palette, Buffer.of(0, 255, 255, 0), 2, 1, 256);
  const entry = images([swfTag(36, raw)])[0]!;
  expect(pngRows(entry.bytes, 6)).toEqual(
    Buffer.of(0, 0, 0, 0, 0, 7, 10, 29, 255),
  );
});

it.each([
  [20, indexed(Buffer.of(1, 2, 3), Buffer.of(1, 0, 0, 0), 1, 1, 1)],
  [36, indexed(Buffer.of(1, 2, 3, 0), Buffer.alloc(4), 1, 1, 1)],
  [36, indexed(Buffer.of(1, 2, 3, 4), Buffer.alloc(4), 1, 1, 2)],
  [20, indexed(Buffer.of(1, 2, 3), Buffer.of(0, 0, 0), 3, 1, 1)],
  [20, indexed(Buffer.of(1, 2, 3), Buffer.alloc(8), 4, 1, 1)],
  [36, Buffer.of(1, 0, 3, 1, 0, 1, 0, 0)],
] as const)(
  "keeps invalid palettes, indices and rows in the original tag %#",
  (code, raw) => {
    const entry = images([swfTag(code, raw)])[0]!;
    expect(entry.metadata).toMatchObject({
      bitmap_format: 3,
      conversion: "malformed",
      image_format: null,
    });
    expect(entry.bytes.equals(raw)).toBe(true);
  },
);

const packed = (values: readonly number[]) => {
  const bytes = Buffer.alloc(values.length * 2);
  values.forEach((value, at) => bytes.writeUInt16BE(value, at * 2));
  return bytes;
};

it("expands big-endian RGB555 rows, ignoring the padding word", () => {
  const bytes = packed([
    0x7c00, 0x03e0, 0x001f, 0xffff, 0x7fff, 0x0401, 0x7bde, 0x8000,
  ]);
  const entry = images([swfTag(20, payload(bytes, 3, 2, 4))])[0]!;
  expect(entry.metadata).toMatchObject({
    bitmap_format: 4,
    width: 3,
    height: 2,
    conversion: "png",
  });
  const expected = Buffer.of(
    0,
    255,
    0,
    0,
    0,
    255,
    0,
    0,
    0,
    255,
    0,
    255,
    255,
    255,
    8,
    0,
    8,
    247,
    247,
    247,
  );
  expect(pngRows(entry.bytes, 2).equals(expected)).toBe(true);
});

it.each([
  {
    name: "RGB",
    format: 5,
    clear: Buffer.of(0, 10, 20, 30, 0, 0, 0, 0),
    set: Buffer.of(255, 10, 20, 30, 1, 0, 0, 0),
    row: [0, 10, 20, 30, 0, 0, 0],
  },
  {
    name: "RGB555",
    format: 4,
    clear: packed([0x7c00, 0x0001]),
    set: packed([0xfc00, 0x8001]),
    row: [0, 255, 0, 0, 0, 0, 8],
  },
])(
  "writes the same $name pixels whether or not reserved bits are set",
  ({ format, clear, set, row }) => {
    const [plain, filled] = images(
      [clear, set].map((raw) => swfTag(20, payload(raw, 2, 1, format))),
    );
    expect(pngRows(plain!.bytes, 2).equals(Buffer.from(row))).toBe(true);
    expect(filled!.metadata.conversion).toBe("png");
    expect(filled!.bytes.equals(plain!.bytes)).toBe(true);
  },
);

it("rounds every five-bit level to the nearest eight-bit sample", () => {
  const pixels = Array.from({ length: 32 }, (_, i) => i * 0x421);
  const tag = swfTag(20, payload(packed(pixels), 32, 1, 4));
  const gray = Buffer.from([
    0,
    ...Array.from({ length: 96 }, (_, i) =>
      Math.round((Math.floor(i / 3) * 255) / 31),
    ),
  ]);
  expect(pngRows(images([tag])[0]!.bytes, 2).equals(gray)).toBe(true);
});

it.each([
  [packed([0, 0, 0]), 3],
  [packed([1, 2, 3, 4]), 2],
] as const)(
  "preserves a packed bitmap with an incorrect row size %#",
  (pixels, width) => {
    const raw = payload(pixels, width, 1, 4);
    const entry = images([swfTag(20, raw)])[0]!;
    expect(entry.metadata).toMatchObject({
      bitmap_format: 4,
      conversion: "malformed",
      image_format: null,
    });
    expect(entry.bytes.equals(raw)).toBe(true);
  },
);

it("checks the padded input and expanded row size before writing RGB pixels", () => {
  const raw = payload(packed([1, 2, 3, 0]), 3, 1, 4);
  const tag = swfTag(20, raw);
  for (const [effective, required] of [
    [7, 8],
    [17, 18],
  ] as const) {
    const entry = images([tag], effective)[0]!;
    expect(entry.metadata).toMatchObject({
      conversion: "limited",
      conversion_limits: [
        {
          parameter: "artifact_limits.expanded_bytes",
          effective,
          required_at_least: required,
        },
      ],
    });
    expect(entry.bytes.equals(raw)).toBe(true);
  }
});
