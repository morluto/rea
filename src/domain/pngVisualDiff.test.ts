import { crc32, deflateSync } from "node:zlib";

import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { z } from "zod";

import { DiffImageWriter } from "./pngChangedRegions.js";
import { readPngHeaderDimensions } from "./pngHeader.js";
import {
  animatedPngFixture,
  grayscale16Png,
  pngChunk,
  pngFromIdat,
} from "../../tests/fixtures/pngChunk.js";
import { comparePngScreenshots, isOneColourPng } from "./pngVisualDiff.js";
import {
  AnalysisResourceConstraintError,
  AnalysisTargetFailureError,
} from "./analysisErrorCore.js";
import { projectAnalysisError } from "./analysisErrorProjection.js";
import {
  compareWebScreenshotsInputSchema,
  createWebScreenshotArtifact,
  webScreenshotDiffSchema,
} from "./webScreenshot.js";

const compareFixture = (
  input: z.input<typeof compareWebScreenshotsInputSchema>,
) => comparePngScreenshots(compareWebScreenshotsInputSchema.parse(input));

describe("PNG header admission", () => {
  it.each([16, 20])(
    "shares dimension admission with header sniffing at %s",
    (offset) => {
      for (const dimension of [0, 0x8000_0000]) {
        const bytes = png(1, 1, [0, 0, 0, 255]);
        bytes.writeUInt32BE(dimension, offset);
        bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
        expect(readPngHeaderDimensions(bytes)).toBeUndefined();
        const image = createWebScreenshotArtifact(bytes);
        expect(() =>
          compareFixture({
            before: image,
            after: image,
          }),
        ).toThrow("Invalid PNG header");
      }
    },
  );

  it.each([24, 25, 26, 27, 28])(
    "rejects unknown IHDR encoding fields at %s",
    (offset) => {
      const bytes = png(1, 1, [0, 0, 0, 255]);
      bytes[offset] = 255;
      bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
      expect(readPngHeaderDimensions(bytes)).toBeUndefined();
      const image = createWebScreenshotArtifact(bytes);
      expect(() =>
        compareFixture({
          before: image,
          after: image,
        }),
      ).toThrow("Invalid PNG header");
    },
  );
});

describe("PNG visual diff", () => {
  it("reports exact changed-pixel and channel metrics", () => {
    const before = artifact(1, 1, [0, 0, 0, 255]);
    const after = artifact(1, 1, [10, 0, 0, 255]);
    const result = compareFixture({ before, after });

    expect(result).toMatchObject({
      status: "different",
      compared_pixels: 1,
      changed_pixels: 1,
      changed_ratio: 1,
      maximum_channel_delta: 10,
      mean_absolute_channel_delta: 2.5,
    });
  });

  it("applies a channel threshold and reports dimension mismatch", () => {
    const one = artifact(1, 1, [0, 0, 0, 255]);
    const near = artifact(1, 1, [2, 0, 0, 255]);
    expect(
      compareFixture({
        before: one,
        after: near,
        channel_threshold: 2,
      }),
    ).toMatchObject({
      status: "identical",
      compared_pixels: 1,
      changed_pixels: 0,
      changed_ratio: 0,
      maximum_channel_delta: 2,
      mean_absolute_channel_delta: 0.5,
    });
    expect(
      compareFixture({
        before: one,
        after: artifact(2, 1, [0, 0, 0, 255, 0, 0, 0, 255]),
      }),
    ).toMatchObject({ status: "dimension_mismatch", compared_pixels: 0 });
  });

  it.each([
    [1, 9, [1, 0xaa, 0x55, 2, 0xab, 0x80]],
    [2, 9, [1, 0x44, 0, 0x3b, 2, 0xcd, 0xcd, 0xc0]],
    [4, 3, [1, 0x10, 15, 2, 0xf1, 0xf0]],
    [8, 3, [1, 1, 255, 1, 2, 255, 1, 255]],
  ] as const)(
    "unfilters %i-bit palette bytes before skipping row padding",
    (depth, width, rows) => {
      const palette = Buffer.from([10, 20, 30, 60, 70, 80]);
      const indexed = createWebScreenshotArtifact(
        pngFromIdat(
          width,
          2,
          3,
          deflateSync(Buffer.from(rows)),
          Buffer.of(0),
          depth,
          palette,
        ),
      );
      const a = [10, 20, 30, 0];
      const b = [60, 70, 80, 255];
      const pixels = Array.from({ length: width * 2 }, (_, i) =>
        i % 2 === 0 ? b : a,
      );
      const rgba = artifact(width, 2, pixels.flat());
      for (const [before, after] of [
        [indexed, rgba],
        [rgba, indexed],
        [indexed, indexed],
      ] as const)
        expect(compareFixture({ before, after })).toMatchObject({
          status: "identical",
          compared_pixels: width * 2,
          maximum_channel_delta: 0,
        });
    },
  );

  it("shares indexed scanlines across different notes and IDAT boundaries", () => {
    const width = 1024;
    const data = deflateSync(Buffer.alloc(1 + width));
    const frame = pngFromIdat(
      width,
      1,
      3,
      data.subarray(0, 2),
      undefined,
      8,
      Buffer.alloc(6),
    );
    const annotated = (note: string, ...parts: Buffer[]) =>
      createWebScreenshotArtifact(
        Buffer.concat([
          frame.subarray(0, -12),
          ...parts.map((part) => pngChunk("IDAT", part)),
          pngChunk("tEXt", Buffer.from("Comment\0" + note)),
          frame.subarray(-12),
        ]),
      );
    const before = annotated("first", data.subarray(2));
    const after = annotated("second", data.subarray(2));
    expect(before.sha256).not.toBe(after.sha256);
    const pixels = vi.spyOn(globalThis, "Uint32Array");
    onTestFinished(() => pixels.mockRestore());
    const result = compareFixture({
      before,
      after,
      include_diff_image: true,
      regions: [{ x: 4, y: 0, width: 40, height: 1 }],
    });
    expect(result).toMatchObject({
      status: "identical",
      compared_pixels: width,
      region_diffs: [{ compared_pixels: 40, maximum_channel_delta: 0 }],
    });
    expect(result).not.toHaveProperty("diff_image");
    const empty = Buffer.alloc(0);
    const split = annotated(
      "split",
      empty,
      data.subarray(2, 5),
      empty,
      data.subarray(5),
      empty,
    );
    const single = createWebScreenshotArtifact(
      pngFromIdat(width, 1, 3, data, undefined, 8, Buffer.alloc(6)),
    );
    expect(compareFixture({ before: single, after: split }).status).toBe(
      "identical",
    );
    expect(compareFixture({ before: split, after: single }).status).toBe(
      "identical",
    );
    expect(pixels).not.toHaveBeenCalledWith(width);

    const corrupt = Buffer.from(data.subarray(2));
    corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
    expect(() =>
      compareFixture({ before: single, after: annotated("corrupt", corrupt) }),
    ).toThrow(
      expect.objectContaining({
        field: "after",
        message: "Invalid PNG image data",
      }),
    );
    const truncated = data.subarray(2, -1);
    const damaged = annotated("short", truncated);
    for (const [first, field] of [
      [before, "after"],
      [annotated("also short", truncated), "before"],
    ] as const)
      expect(() => compareFixture({ before: first, after: damaged })).toThrow(
        expect.objectContaining({ field, message: "Invalid PNG image data" }),
      );
  });

  it("compares recompressed palette scanlines without expanding either frame", () => {
    const width = 512;
    const height = 256;
    const rows = Buffer.alloc((width + 1) * height);
    const palette = Buffer.alloc(768);
    palette[3] = 200;
    const frame = (level: number) =>
      createWebScreenshotArtifact(
        pngFromIdat(
          width,
          height,
          3,
          deflateSync(rows, { level }),
          undefined,
          8,
          palette,
        ),
      );
    const before = frame(1);
    const after = frame(9);
    expect(before.sha256).not.toBe(after.sha256);
    const pixels = vi.spyOn(globalThis, "Uint32Array");
    onTestFinished(() => pixels.mockRestore());
    expect(
      compareFixture({
        before,
        after,
        include_diff_image: true,
        regions: [{ x: 1, y: 0, width: 10, height: 1 }],
      }),
    ).toMatchObject({
      status: "identical",
      compared_pixels: width * height,
      region_diffs: [{ compared_pixels: 10, maximum_channel_delta: 0 }],
    });
    expect(pixels).not.toHaveBeenCalledWith(width * height);

    rows[rows.length - 1] = 1;
    expect(compareFixture({ before, after: frame(9) })).toMatchObject({
      changed_pixels: 1,
      maximum_channel_delta: 200,
    });
  });

  it.each([
    ["full palette", 3, 1],
    ["RGB", 2, 3],
    ["grayscale", 0, 1],
    ["grayscale with alpha", 4, 2],
  ] as const)(
    "skips RGBA expansion for refiltered %s rows",
    (_, type, channels) => {
      const width = 512;
      const stride = 1 + width * channels;
      const palette = Buffer.alloc(768);
      palette[3] = 255;
      const frame = (rows: Buffer) =>
        createWebScreenshotArtifact(
          pngFromIdat(
            width,
            2,
            type,
            deflateSync(rows),
            undefined,
            8,
            type === 3 ? palette : undefined,
          ),
        );
      const rows = Buffer.alloc(stride * 2, 1);
      rows[0] = rows[stride] = 0;
      const before = frame(rows);
      rows[stride] = 2;
      rows.fill(0, stride + 1);
      const after = frame(rows);
      const pixels = vi.spyOn(globalThis, "Uint32Array");
      const bytes = vi.spyOn(Buffer, "alloc");
      try {
        expect(
          compareFixture({ before, after, include_diff_image: true }).status,
        ).toBe("identical");
        expect(pixels).not.toHaveBeenCalledWith(width * 2);
        expect(bytes).not.toHaveBeenCalledWith(width * 2 * 4);
      } finally {
        bytes.mockRestore();
        pixels.mockRestore();
      }
      rows[rows.length - 1] = 255;
      expect(
        compareFixture({ before, after: frame(rows) }).changed_pixels,
      ).toBe(1);
    },
  );

  it("compares refiltered short palettes before expanding the frames", () => {
    const width = 512;
    const height = 256;
    const palette = Buffer.of(0, 0, 0, 200, 0, 0);
    const frame = (rows: Buffer) =>
      createWebScreenshotArtifact(
        pngFromIdat(width, height, 3, deflateSync(rows), undefined, 8, palette),
      );
    const plain = Buffer.alloc((width + 1) * height, 1);
    const sub = Buffer.alloc(plain.length);
    for (let i = 0; i < plain.length; i += width + 1) {
      plain[i] = 0;
      sub[i] = 1;
      sub[i + 1] = 1;
    }
    const before = frame(plain);
    const pixels = vi.spyOn(globalThis, "Uint32Array");
    onTestFinished(() => pixels.mockRestore());
    expect(compareFixture({ before, after: frame(sub) }).status).toBe(
      "identical",
    );
    expect(pixels).not.toHaveBeenCalledWith(width * height);

    sub[sub.length - 1] = 1;
    expect(() => compareFixture({ before, after: frame(sub) })).toThrow(
      expect.objectContaining({
        field: "after",
        message: "Invalid PNG palette index",
      }),
    );
    sub[sub.length - 1] = 255;
    expect(compareFixture({ before, after: frame(sub) })).toMatchObject({
      changed_pixels: 1,
      maximum_channel_delta: 200,
    });
  });

  it("distinguishes palette, transparency and sample depth with identical IDAT bytes", () => {
    const data = deflateSync(Buffer.of(0, 0x40));
    const palette = Buffer.of(20, 0, 0, 90, 0, 0);
    const frame = (colors: Buffer, depth = 1, alpha = 255) =>
      createWebScreenshotArtifact(
        pngFromIdat(1, 1, 3, data, Buffer.of(alpha), depth, colors),
      );
    const before = frame(palette);
    for (const [after, delta] of [
      [frame(Buffer.of(30, 0, 0, 90, 0, 0)), 10],
      [frame(palette, 1, 200), 55],
      [frame(palette, 2), 70],
    ] as const)
      expect(compareFixture({ before, after })).toMatchObject({
        changed_pixels: 1,
        maximum_channel_delta: delta,
      });
  });

  it("checks color keys and channel counts before sharing PNG scanlines", () => {
    const data = deflateSync(Buffer.of(0, 20));
    const before = createWebScreenshotArtifact(pngFromIdat(1, 1, 0, data));
    const keyed = createWebScreenshotArtifact(
      pngFromIdat(1, 1, 0, data, Buffer.of(0, 20)),
    );
    expect(compareFixture({ before, after: keyed })).toMatchObject({
      changed_pixels: 1,
      maximum_channel_delta: 255,
    });
    const after = createWebScreenshotArtifact(pngFromIdat(1, 1, 2, data));
    expect(() => compareFixture({ before, after })).toThrow(
      expect.objectContaining({
        field: "after",
        message: "Unexpected PNG size",
      }),
    );
  });

  it.each([0, 2])(
    "skips drawing a diff when an indexed screenshot matches within threshold %i",
    (delta) => {
      const palette = Buffer.alloc(256 * 3);
      palette.set([255, 255, 255], 0);
      palette.set([21, 130, 249], 254 * 3);
      const alpha = Buffer.alloc(256, 255);
      alpha[254] = 171;
      alpha[255] = 0;
      const before = createWebScreenshotArtifact(
        pngFromIdat(
          3,
          1,
          3,
          deflateSync(Buffer.of(0, 255, 254, 0)),
          alpha,
          8,
          palette,
        ),
      );
      const middle = [21, 130, 249, 171 - delta];
      const after = artifact(3, 1, [0, 0, 0, 0, ...middle, 255, 255, 255, 255]);
      const pixel = vi.spyOn(DiffImageWriter.prototype, "pixel");
      onTestFinished(() => pixel.mockRestore());
      const region = { x: 1, y: 0, width: 2, height: 1 };
      const result = compareFixture({
        before,
        after,
        include_diff_image: true,
        channel_threshold: delta,
        regions: [region],
      });
      expect(result).toMatchObject({
        status: "identical",
        maximum_channel_delta: delta,
        mean_absolute_channel_delta: delta / 12,
        region_diffs: [
          {
            region,
            compared_pixels: 2,
            changed_pixels: 0,
            maximum_channel_delta: delta,
            mean_absolute_channel_delta: delta / 8,
          },
        ],
      });
      expect(result).not.toHaveProperty("diff_image");
      expect(pixel).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      rows: Buffer.of(0, 0, 0, 5, 0, 0),
      entries: 256,
      depth: 8,
      message: "Unsupported PNG filter",
    },
    {
      rows: Buffer.of(0, 0x4f, 2, 0x40),
      entries: 2,
      depth: 2,
      message: "Invalid PNG palette index",
    },
    {
      rows: Buffer.of(0, 0, 0, 1, 1, 1),
      entries: 2,
      depth: 8,
      message: "Invalid PNG palette index",
    },
  ])(
    "rejects $message at $depth bits even for identical PNGs or mismatched dimensions",
    ({ rows, entries, depth, message }) => {
      const frame = (data: Buffer) =>
        createWebScreenshotArtifact(
          pngFromIdat(
            2,
            2,
            3,
            data,
            undefined,
            depth,
            Buffer.alloc(entries * 3),
          ),
        );
      const image = frame(deflateSync(rows));
      const recompressed = frame(deflateSync(rows, { level: 0 }));
      const corrupt = frame(Buffer.of(0));
      for (const after of [{ ...image }, recompressed, corrupt])
        expect(() => compareFixture({ before: image, after })).toThrow(
          expect.objectContaining({ field: "before", message }),
        );
      const smaller = artifact(1, 1, [0, 0, 0, 255]);
      expect(() => compareFixture({ before: image, after: smaller })).toThrow(
        expect.objectContaining({ field: "before", message }),
      );
      expect(() => compareFixture({ before: smaller, after: image })).toThrow(
        expect.objectContaining({ field: "after", message }),
      );
    },
  );

  it("rejects palette indexes outside the supplied entries", () => {
    const image = createWebScreenshotArtifact(
      pngFromIdat(
        1,
        1,
        3,
        deflateSync(Buffer.of(0, 0x80)),
        undefined,
        2,
        Buffer.alloc(6),
      ),
    );
    expect(() =>
      compareFixture({ before: artifact(1, 1, [0, 0, 0, 255]), after: image }),
    ).toThrow(
      expect.objectContaining({
        field: "after",
        message: "Invalid PNG palette index",
      }),
    );
    expect(isOneColourPng(image.data_base64)).toBeUndefined();
  });

  it("unfilters grayscale scanlines before applying a transparency key", () => {
    const gray = createWebScreenshotArtifact(
      pngFromIdat(
        2,
        2,
        0,
        deflateSync(Buffer.from([1, 8, 2, 2, 2, 255])),
        Buffer.from([0, 10]),
      ),
    );
    const rgba = artifact(
      2,
      2,
      [8, 8, 8, 255, 10, 10, 10, 0, 10, 10, 10, 0, 9, 9, 9, 255],
    );
    for (const [before, after] of [
      [gray, rgba],
      [rgba, gray],
    ] as const)
      expect(compareFixture({ before, after })).toMatchObject({
        status: "identical",
        compared_pixels: 4,
        maximum_channel_delta: 0,
      });
  });

  it("preserves grayscale alpha and locates an alpha-only change", () => {
    const after = createWebScreenshotArtifact(
      pngFromIdat(2, 1, 4, deflateSync(Buffer.from([1, 40, 255, 5, 254]))),
    );
    const before = artifact(2, 1, [40, 40, 40, 255, 45, 45, 45, 255]);
    expect(
      compareFixture({ before, after, include_diff_image: true }),
    ).toMatchObject({
      status: "different",
      changed_pixels: 1,
      changed_bounds: { x: 1, y: 0, width: 1, height: 1 },
      maximum_channel_delta: 2,
      mean_absolute_channel_delta: 0.25,
    });
  });

  it.each([
    [0, 1],
    [0, 3],
    [4, 2],
  ])("rejects color type %i with a %i-byte tRNS", (colorType, length) => {
    const image = transparencyArtifact(
      colorType,
      Buffer.alloc(length),
      [10, 20],
    );
    expect(() => compareFixture({ before: image, after: image })).toThrow(
      "Unsupported PNG transparency",
    );
  });

  it("preserves RGB transparent-color samples when comparing RGBA pixels", () => {
    const transparent = Buffer.alloc(6);
    transparent.writeUInt16BE(10, 0);
    transparent.writeUInt16BE(20, 2);
    transparent.writeUInt16BE(30, 4);
    const rgb = createWebScreenshotArtifact(
      encodePng(4, 1, [0, 10, 20, 30, 11, 20, 30, 10, 21, 30, 10, 20, 31], {
        colorType: 2,
        transparency: transparent,
      }),
    );
    const rgba = artifact(
      4,
      1,
      [10, 20, 30, 0, 11, 20, 30, 255, 10, 21, 30, 255, 10, 20, 31, 255],
    );
    expect(compareFixture({ before: rgb, after: rgba })).toMatchObject({
      status: "identical",
      changed_pixels: 0,
      maximum_channel_delta: 0,
    });
  });

  it("masks unused transparency-key bits before comparing 8-bit samples", () => {
    const key = Buffer.alloc(6);
    key.writeUInt16BE(266, 0);
    key.writeUInt16BE(0xfe14, 2);
    key.writeUInt16BE(0xff1e, 4);
    const rgb = transparencyArtifact(2, key, [10, 20, 30]);
    const result = compareFixture({
      before: rgb,
      after: artifact(1, 1, [10, 20, 30, 0]),
    });
    expect(result).toMatchObject({ status: "identical", changed_pixels: 0 });
    expect(result.limitations).toContainEqual(
      expect.stringMatching(
        /tRNS.*only.*six-byte RGB.*RGBA.*another length.*rejected/iu,
      ),
    );
  });

  it.each([0, 5, 7])("rejects an RGB tRNS chunk of length %i", (length) => {
    const image = transparencyArtifact(2, Buffer.alloc(length), [10, 20, 30]);
    expect(() => compareFixture({ before: image, after: image })).toThrow(
      "Unsupported PNG transparency",
    );
  });

  it("rejects tRNS on an RGBA image instead of dropping its transparency data", () => {
    const image = transparencyArtifact(6, Buffer.alloc(6), [10, 20, 30, 255]);
    expect(() => compareFixture({ before: image, after: image })).toThrow(
      "Unsupported PNG transparency",
    );
  });

  it("rejects malformed PNG dimensions after validating image data", () => {
    const image = artifact(2, 1, [0, 0, 0, 255]);
    expect(() =>
      compareFixture({
        before: image,
        after: image,
      }),
    ).toThrow("Unexpected PNG size");
  });

  it("rejects metrics that cannot represent their comparison status", () => {
    const image = artifact(1, 1, [0, 0, 0, 255]);
    const result = compareFixture({ before: image, after: image });

    expect(
      webScreenshotDiffSchema.safeParse({
        ...result,
        status: "dimension_mismatch",
      }).success,
    ).toBe(false);
    expect(
      webScreenshotDiffSchema.safeParse({
        ...result,
        compared_pixels: 2,
      }).success,
    ).toBe(false);
  });
});

describe("isOneColourPng", () => {
  it("checks indexed and RGB frames without a full RGBA allocation", () => {
    const width = 1024;
    const frame = (colorType: number, channels: number, palette?: Buffer) =>
      pngFromIdat(
        width,
        1,
        colorType,
        deflateSync(Buffer.alloc(1 + width * channels)),
        undefined,
        8,
        palette,
      ).toString("base64");
    const indexed = frame(3, 1, Buffer.alloc(6));
    const rgb = frame(2, 3);
    const pixels = vi.spyOn(globalThis, "Uint32Array");
    const bytes = vi.spyOn(Buffer, "alloc");
    try {
      expect(isOneColourPng(indexed)).toBe(true);
      expect(isOneColourPng(rgb)).toBe(true);
      expect(pixels).not.toHaveBeenCalledWith(width);
      expect(bytes).not.toHaveBeenCalledWith(width * 4);
    } finally {
      bytes.mockRestore();
      pixels.mockRestore();
    }
  });

  it("checks all used indexes even when the same packed byte ends a row", () => {
    const frame = (...row: number[]) =>
      pngFromIdat(
        5,
        1,
        3,
        deflateSync(Buffer.of(0, ...row)),
        undefined,
        4,
        Buffer.of(0, 0, 0, 1, 1, 1, 2, 2, 2),
      ).toString("base64");
    expect(isOneColourPng(frame(0x11, 0x11, 0x13))).toBe(true);
    expect(isOneColourPng(frame(0x12, 0x11, 0x12))).toBe(false);
    expect(isOneColourPng(frame(0x12, 0x13, 0x13))).toBeUndefined();
  });

  it("compares palette colors and alpha even when their indexes differ", () => {
    const frame = (alpha?: Buffer) =>
      pngFromIdat(
        2,
        1,
        3,
        deflateSync(Buffer.of(0, 0x40)),
        alpha,
        1,
        Buffer.alloc(6),
      ).toString("base64");
    expect(isOneColourPng(frame())).toBe(true);
    expect(isOneColourPng(frame(Buffer.of(254)))).toBe(false);
  });

  it("checks both intensity and alpha in grayscale frames", () => {
    const frame = (colorType: number, samples: number[]) =>
      pngFromIdat(
        2,
        1,
        colorType,
        deflateSync(Buffer.from([0, ...samples])),
      ).toString("base64");
    expect(isOneColourPng(frame(0, [30, 30]))).toBe(true);
    expect(isOneColourPng(frame(0, [30, 31]))).toBe(false);
    expect(isOneColourPng(frame(4, [30, 255, 30, 254]))).toBe(false);
  });

  it("does not classify an animation by its single-colour default image", () => {
    const { fallback, animated } = animatedPngFixture(false);
    expect(isOneColourPng(fallback.toString("base64"))).toBe(true);
    expect(isOneColourPng(animated.toString("base64"))).toBeUndefined();
  });

  it("accepts a single pixel and detects an alpha change at the row boundary", () => {
    const pixel = [15, 35, 55, 75];
    expect(isOneColourPng(png(1, 1, pixel).toString("base64"))).toBe(true);
    const pixels = [...pixel, ...pixel, 15, 35, 55, 76, ...pixel];
    expect(isOneColourPng(png(2, 2, pixels).toString("base64"))).toBe(false);
  });

  it("tells a one-colour frame from a drawn one, and an unreadable one from both", () => {
    const base64 = (pixels: readonly number[]) =>
      png(2, 2, pixels).toString("base64");
    const black = [0, 0, 0, 255];

    expect(
      isOneColourPng(base64([...black, ...black, ...black, ...black])),
    ).toBe(true);
    expect(
      isOneColourPng(base64([...black, ...black, ...black, 0, 0, 1, 255])),
    ).toBe(false);
    expect(isOneColourPng("AAAA")).toBeUndefined();
  });
});

describe("PNG comparison memory budget", () => {
  it("charges one RGBA lookup table in the peak indexed decode", () => {
    const data = deflateSync(Buffer.alloc(512 * 513));
    const estimate = (palette?: Buffer) => {
      const type = palette === undefined ? 0 : 3;
      const image = createWebScreenshotArtifact(
        pngFromIdat(512, 512, type, data, undefined, 8, palette),
      );
      try {
        compareFixture({
          before: image,
          after: image,
          max_working_memory_bytes: 1024 * 1024,
        });
      } catch (cause: unknown) {
        if (!(cause instanceof AnalysisResourceConstraintError)) throw cause;
        return (
          Number(cause.reportedLimits?.estimated_working_memory_bytes) -
          2 * image.bytes
        );
      }
      throw new Error("expected PNG working-memory rejection");
    };
    const grayscale = estimate();
    expect(estimate(Buffer.alloc(6))).toBe(grayscale + 8);
    expect(estimate(Buffer.alloc(768))).toBe(grayscale + 1024);
  });

  it("reserves the expanded palette frames before inflating packed scanlines", () => {
    const image = createWebScreenshotArtifact(
      pngFromIdat(6000, 5500, 3, Buffer.of(0), undefined, 1, Buffer.alloc(3)),
    );
    expect(() => compareFixture({ before: image, after: image })).toThrow(
      AnalysisResourceConstraintError,
    );
  });

  it("reserves the second grayscale expansion before inflating either image", () => {
    const image = createWebScreenshotArtifact(
      pngFromIdat(6000, 4900, 0, Buffer.from([0])),
    );
    expect(() => compareFixture({ before: image, after: image })).toThrow(
      AnalysisResourceConstraintError,
    );
  });

  it("admits compacted scanlines while still validating the inflated length", () => {
    const image = createWebScreenshotArtifact(headerOnlyPng(4480, 4000));
    expect(() => compareFixture({ before: image, after: image })).toThrow(
      "Unexpected PNG size",
    );
  });

  it("counts the later RGBA frame once when regions are recorded", () => {
    const image = createWebScreenshotArtifact(headerOnlyPng(5000, 4450));
    expect(() => compareFixture({ before: image, after: image })).toThrow(
      "Unexpected PNG size",
    );
  });

  it("charges the extra compressed buffer for split IDAT chunks", () => {
    const compressed = deflateSync(Buffer.from([0]));
    const image = createWebScreenshotArtifact(
      Buffer.concat([
        headerOnlyPng(0x7fffffff, 1).subarray(0, 33),
        pngChunk("IDAT", compressed.subarray(0, 2)),
        pngChunk("IDAT", compressed.subarray(2)),
        pngChunk("IEND", Buffer.alloc(0)),
      ]),
    );
    expect(() => compareFixture({ before: image, after: image })).toThrow(
      expect.objectContaining({
        reportedLimits: expect.objectContaining({
          estimated_working_memory_bytes: "25769803935",
        }),
      }),
    );
  });

  it("reports the preflight byte estimate without promising a retry value", () => {
    const side = 384;
    const image = createWebScreenshotArtifact(
      pngFromIdat(
        side,
        side,
        6,
        deflateSync(Buffer.alloc(side * (1 + 4 * side)), { level: 0 }),
      ),
    );

    try {
      compareFixture({
        before: image,
        after: image,
        max_working_memory_bytes: 1024 * 1024,
      });
      throw new Error("expected PNG preflight memory rejection");
    } catch (cause: unknown) {
      if (!(cause instanceof AnalysisResourceConstraintError)) throw cause;
      const details = projectAnalysisError(cause).details;
      expect(details?.reported_limits).toMatchObject({
        estimated_working_memory_bytes: String(2 * image.bytes),
        before_dimensions: null,
        after_dimensions: null,
      });
      expect(details?.refusal).toMatchObject({ kind: "adjustable_budget" });
      expect(details?.limit).toMatchObject({
        effective_value: 1024 * 1024,
        parameter: "max_working_memory_bytes",
      });
      expect(details?.limit).not.toHaveProperty("required_value");
    }
  });

  it("classifies legal huge dimensions as a memory constraint before inflate", () => {
    const image = createWebScreenshotArtifact(headerOnlyPng(0x7fffffff, 1));
    const input = compareWebScreenshotsInputSchema.parse({
      before: image,
      after: image,
    });

    try {
      comparePngScreenshots(input);
      throw new Error("expected PNG working-memory rejection");
    } catch (cause: unknown) {
      expect(cause).toBeInstanceOf(AnalysisResourceConstraintError);
      expect(cause).toMatchObject({
        resource: "memory",
        reportedLimits: {
          maximum_working_memory_bytes: 256 * 1024 * 1024,
          estimated_working_memory_bytes: "25769803902",
          before_dimensions: { width: 0x7fffffff, height: 1 },
          after_dimensions: { width: 0x7fffffff, height: 1 },
        },
      });
      if (!(cause instanceof AnalysisResourceConstraintError)) throw cause;
      const projected = projectAnalysisError(cause);
      expect(projected.retryable).toBe(false);
      expect(projected.details?.limit).toBeUndefined();
      expect(projected.details?.refusal).toEqual({
        kind: "fixed_ceiling",
        operation: "compare_web_screenshots",
        allowance: "The screenshot comparison working-memory ceiling",
        allowance_kind: "bytes",
        limit: 2 * 1024 * 1024 * 1024,
        unit: "bytes",
        narrowing:
          "Capture smaller screenshots or reduce their viewport dimensions.",
      });
    }
  });
});

it("admits a pair at exactly the reported memory requirement", () => {
  const pixels = Array.from({ length: 512 * 512 }, () => [0, 0, 0, 255]).flat();
  const before = createWebScreenshotArtifact(png(512, 512, pixels));
  const after = createWebScreenshotArtifact(
    png(512, 512, [255, ...pixels.slice(1)]),
  );
  const compare = (max_working_memory_bytes: number) =>
    compareFixture({ before, after, max_working_memory_bytes });
  const refusal = (maximum: number) => {
    try {
      compare(maximum);
    } catch (cause: unknown) {
      if (cause instanceof AnalysisResourceConstraintError) return cause;
      throw cause;
    }
    throw new Error("expected PNG working-memory rejection");
  };
  const required = Number(
    refusal(1024 * 1024).reportedLimits?.estimated_working_memory_bytes,
  );
  expect(refusal(required - 1).limit).toMatchObject({
    parameter: "max_working_memory_bytes",
    effective_value: required - 1,
    required_value: required,
    default_value: 256 * 1024 * 1024,
  });
  expect(
    projectAnalysisError(refusal(required - 1)).details?.refusal,
  ).toMatchObject({ kind: "adjustable_budget" });
  expect(compare(required)).toMatchObject({
    status: "different",
    changed_pixels: 1,
  });
});

describe("PNG chunk integrity", () => {
  it.each(["IHDR", "IDAT", "IEND"])(
    "rejects a corrupt %s chunk checksum",
    (type) => {
      const bytes = png(1, 1, [0, 0, 0, 255]);
      let offset = 8;
      while (offset < bytes.length) {
        const length = bytes.readUInt32BE(offset);
        if (bytes.subarray(offset + 4, offset + 8).toString("ascii") === type) {
          bytes[offset + 8 + length] = (bytes[offset + 8 + length] ?? 0) ^ 1;
          break;
        }
        offset += length + 12;
      }
      expect(readPngHeaderDimensions(bytes)).toEqual(
        type === "IHDR" ? undefined : { width: 1, height: 1 },
      );
      const image = createWebScreenshotArtifact(bytes);
      expect(() =>
        compareFixture({
          before: image,
          after: image,
        }),
      ).toThrow("Invalid PNG chunk checksum");
    },
  );

  it("reports a CRC-valid but corrupt compressed stream as invalid PNG data", () => {
    const header = Buffer.from(png(1, 1, [0, 0, 0, 255]).subarray(16, 29));
    const image = createWebScreenshotArtifact(
      Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk("IHDR", header),
        pngChunk("IDAT", Buffer.from("bad")),
        pngChunk("IEND", Buffer.alloc(0)),
      ]),
    );
    expect(() => compareFixture({ before: image, after: image })).toThrow(
      "Invalid PNG image data",
    );
  });

  it("rejects high-bit bytes in a CRC-valid PNG chunk name", () => {
    const bytes = png(1, 1, [0, 0, 0, 255]);
    const headerChunk = Buffer.from(bytes.subarray(8, 33));
    headerChunk[4] = 0xc9;
    headerChunk.writeUInt32BE(crc32(headerChunk.subarray(4, 21)), 21);
    const malformed = createWebScreenshotArtifact(
      Buffer.concat([bytes.subarray(0, 8), headerChunk, bytes.subarray(33)]),
    );
    expect(() =>
      compareFixture({
        before: malformed,
        after: malformed,
      }),
    ).toThrow("Invalid PNG chunk type");
  });

  it("rejects duplicate image headers and unknown critical chunks while preserving ancillary chunks", () => {
    const bytes = png(1, 1, [0, 0, 0, 255]);
    const duplicate = Buffer.concat([
      bytes.subarray(0, 33),
      bytes.subarray(8, 33),
      bytes.subarray(33),
    ]);
    const unknown = Buffer.concat([
      bytes.subarray(0, 33),
      pngChunk("ABCD", Buffer.alloc(0)),
      bytes.subarray(33),
    ]);
    for (const malformed of [duplicate, unknown]) {
      const image = createWebScreenshotArtifact(malformed);
      expect(() =>
        compareFixture({
          before: image,
          after: image,
        }),
      ).toThrow(/Invalid PNG header order|Unsupported critical PNG chunk/u);
    }
    const ancillary = createWebScreenshotArtifact(
      Buffer.concat([
        bytes.subarray(0, 33),
        pngChunk("tEXt", Buffer.from("Comment\0original capture")),
        bytes.subarray(33),
      ]),
    );
    expect(
      compareFixture({
        before: ancillary,
        after: createWebScreenshotArtifact(bytes),
      }).status,
    ).toBe("identical");
  });

  it("rejects bytes after IEND and reports valid unsupported PNG encodings separately", () => {
    const bytes = png(1, 1, [0, 0, 0, 255]);
    const trailing = createWebScreenshotArtifact(
      Buffer.concat([bytes, Buffer.from([0])]),
    );
    expect(() =>
      compareFixture({
        before: trailing,
        after: trailing,
      }),
    ).toThrow("Invalid PNG end chunk");

    const grayscaleBytes = grayscale16Png();
    expect(readPngHeaderDimensions(grayscaleBytes)).toEqual({
      width: 1,
      height: 1,
    });
    const grayscale = createWebScreenshotArtifact(grayscaleBytes);
    expect(() =>
      compareFixture({
        before: grayscale,
        after: grayscale,
      }),
    ).toThrow(AnalysisTargetFailureError);
  });
});

describe("PNG chunk ordering", () => {
  it("rejects malformed or misplaced animation controls", () => {
    const bytes = png(1, 1, [0, 0, 0, 255]);
    const control = pngChunk("acTL", Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]));
    const idat = bytes.subarray(33, -12);
    for (const chunks of [
      [pngChunk("acTL", Buffer.alloc(7)), idat],
      [pngChunk("acTL", Buffer.alloc(8)), idat],
      [pngChunk("acTL", Buffer.from([128, 0, 0, 0, 0, 0, 0, 0])), idat],
      [pngChunk("acTL", Buffer.from([0, 0, 0, 1, 128, 0, 0, 0])), idat],
      [control, control, idat],
      [idat, control],
    ]) {
      const image = createWebScreenshotArtifact(
        Buffer.concat([bytes.subarray(0, 33), ...chunks, bytes.subarray(-12)]),
      );
      expect(() => compareFixture({ before: image, after: image })).toThrow(
        "Invalid PNG animation control",
      );
    }
  });

  it("rejects malformed palettes, interrupted data and misplaced transparency while retaining valid chunks", () => {
    const header = Buffer.from(png(1, 1, [10, 20, 30, 255]).subarray(16, 29));
    header[9] = 2;
    const ihdr = pngChunk("IHDR", header);
    const compressed = deflateSync(Buffer.from([0, 10, 20, 30]));
    const idat = pngChunk("IDAT", compressed);
    const iend = pngChunk("IEND", Buffer.alloc(0));
    const palette = pngChunk("PLTE", Buffer.from([10, 20, 30]));
    const transparency = pngChunk("tRNS", Buffer.from([0, 10, 0, 20, 0, 30]));
    const ancillary = pngChunk("tEXt", Buffer.from("Comment\0retained"));
    const image = (...chunks: readonly Buffer[]) =>
      createWebScreenshotArtifact(
        Buffer.concat([
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
          ...chunks,
        ]),
      );
    const original = image(ihdr, idat, iend);
    const cases = [
      [ihdr, pngChunk("PLTE", Buffer.alloc(1)), idat, iend],
      [ihdr, palette, palette, idat, iend],
      [ihdr, idat, palette, iend],
      [ihdr, transparency, palette, idat, iend],
      [ihdr, transparency, transparency, idat, iend],
      [ihdr, idat, transparency, iend],
      [
        ihdr,
        pngChunk("IDAT", compressed.subarray(0, 6)),
        ancillary,
        pngChunk("IDAT", compressed.subarray(6)),
        iend,
      ],
      [ihdr, idat, pngChunk("IEND", Buffer.from([1]))],
    ];
    for (const chunks of cases) {
      const malformed = image(...chunks);
      expect(() =>
        compareFixture({
          before: malformed,
          after: original,
        }),
      ).toThrow(
        /Invalid PNG palette|Invalid PNG transparency order|Nonconsecutive PNG image data|Invalid PNG end chunk/u,
      );
    }
    const indexedHeader = Buffer.from(header);
    indexedHeader[8] = 1;
    indexedHeader[9] = 3;
    const indexed = (...chunks: Buffer[]) =>
      image(
        pngChunk("IHDR", indexedHeader),
        ...chunks,
        pngChunk("IDAT", deflateSync(Buffer.from([0, 0]))),
        iend,
      );
    expect(() =>
      compareFixture({ before: indexed(), after: original }),
    ).toThrow("Missing PNG palette");
    for (const invalid of [
      indexed(palette, pngChunk("tRNS", Buffer.alloc(0))),
      indexed(palette, pngChunk("tRNS", Buffer.alloc(2))),
      indexed(pngChunk("tRNS", Buffer.of(0)), palette),
    ]) {
      expect(() =>
        compareFixture({ before: invalid, after: original }),
      ).toThrow("Unsupported PNG transparency");
    }
    for (const valid of [
      image(ihdr, palette, idat, iend),
      image(ihdr, ancillary, idat, iend),
      image(
        ihdr,
        pngChunk("IDAT", compressed.subarray(0, 6)),
        pngChunk("IDAT", compressed.subarray(6)),
        iend,
      ),
    ]) {
      expect(
        compareFixture({
          before: valid,
          after: original,
        }).status,
      ).toBe("identical");
    }
  });
});

const artifact = (width: number, height: number, pixels: readonly number[]) =>
  createWebScreenshotArtifact(png(width, height, pixels));

const png = (
  width: number,
  height: number,
  pixels: readonly number[],
): Buffer => {
  const rows: number[] = [];
  for (let row = 0; row < height; row += 1)
    rows.push(0, ...pixels.slice(row * width * 4, (row + 1) * width * 4));
  return encodePng(width, height, rows);
};

const headerOnlyPng = (width: number, height: number): Buffer =>
  encodePng(width, height, [0]);

const encodePng = (
  width: number,
  height: number,
  scanlines: readonly number[],
  format?: { colorType: number; transparency: Buffer },
): Buffer =>
  pngFromIdat(
    width,
    height,
    format?.colorType ?? 6,
    deflateSync(Buffer.from(scanlines)),
    format?.transparency,
  );

const transparencyArtifact = (
  colorType: number,
  transparency: Buffer,
  pixels: readonly number[],
) =>
  createWebScreenshotArtifact(
    encodePng(1, 1, [0, ...pixels], { colorType, transparency }),
  );

describe("PNG scanline reconstruction", () => {
  const vectors = [
    {
      channels: 3,
      filter: 0,
      png: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAMklEQVR4nAEnANj/AABJktskbbYcZa73QACJ0jiByhNcpe5UneYAL3jBCnC5AkuU3SaMSxYRJj8oxo4AAAAASUVORK5CYII=",
    },
    {
      channels: 3,
      filter: 1,
      png: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAI0lEQVR4nGNk8Jx0Gwh+/Phx+zZj5yULEA3mMupXHIQIA7kACxEcT9/316EAAAAASUVORK5CYII=",
    },
    {
      channels: 3,
      filter: 2,
      png: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAIUlEQVR4nGNi8Jx0WyV3m0zquu8OTJ2dy0AATDFBaTAFAGo1FBJVyRtxAAAAAElFTkSuQmCC",
    },
    {
      channels: 3,
      filter: 3,
      png: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAMklEQVR4nAEnANj/AwBJktsAJEkKL1PpDgOJru/PT8HBMrLPz08D6w+lss9Pz8HBsrLPPXgTOqYbBsgAAAAASUVORK5CYII=",
    },
    {
      channels: 3,
      filter: 4,
      png: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAJ0lEQVR4nGNh8Jx0Gwh+/Phx+zZLZ+eyZT/A3GU/WJYt6wQLLwNyAQe1HBGnsGWBAAAAAElFTkSuQmCC",
    },
    {
      channels: 4,
      filter: 0,
      png: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAPklEQVR4nAEzAMz/AABJktskbbYcZa73QInSOIEAyhNcpe5UneYveMEKcLkCSwCU3SaM1R5nsPlCqPE6g8wVSb4Xov31drQAAAAASUVORK5CYII=",
    },
    {
      channels: 4,
      filter: 1,
      png: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAJUlEQVR4nGNk8Jx0W0VFxREIwBTjKeGYpQguUGDKXbUeBFdFBQBY7Q0sBYh93wAAAABJRU5ErkJggg==",
    },
    {
      channels: 4,
      filter: 2,
      png: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAJklEQVR4nGNi8Jx0WyV3m0zquu8OnZcsGplOgcDz53CKCZV76hQA9XchpursqFwAAAAASUVORK5CYII=",
    },
    {
      channels: 4,
      filter: 3,
      png: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAOUlEQVR4nGNm8Jx0W8Uzd31wxRyj8Oq9icyn3gtblIuItLV9/w6i2Jj1r/ywAtLfy7+LTGljKy8HABEfFPZNU3ijAAAAAElFTkSuQmCC",
    },
    {
      channels: 4,
      filter: 4,
      png: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAALklEQVR4nGNh8Jx0W0VFxREIwBTLKSBQ4eY+5QihuEECz7kduU+desf9HEipAAC/kBN7EtzDJQAAAABJRU5ErkJggg==",
    },
  ];
  const expected = {
    3: [
      0, 73, 146, 255, 219, 36, 109, 255, 182, 28, 101, 255, 174, 247, 64, 255,
      137, 210, 56, 255, 129, 202, 19, 255, 92, 165, 238, 255, 84, 157, 230,
      255, 47, 120, 193, 255, 10, 112, 185, 255, 2, 75, 148, 255, 221, 38, 140,
      255,
    ],
    4: [
      0, 73, 146, 219, 36, 109, 182, 28, 101, 174, 247, 64, 137, 210, 56, 129,
      202, 19, 92, 165, 238, 84, 157, 230, 47, 120, 193, 10, 112, 185, 2, 75,
      148, 221, 38, 140, 213, 30, 103, 176, 249, 66, 168, 241, 58, 131, 204, 21,
    ],
  };
  it.each(vectors)(
    "preserves RGB/RGBA pixels for $channels channels and filter $filter",
    ({ channels, png: encoded }) => {
      const decoded = createWebScreenshotArtifact(
        Buffer.from(encoded, "base64"),
      );
      const reference = artifact(4, 3, expected[channels as 3 | 4]);
      for (const [before, after] of [
        [decoded, reference],
        [reference, decoded],
      ] as const) {
        expect(compareFixture({ before, after })).toMatchObject({
          status: "identical",
          compared_pixels: 12,
          changed_pixels: 0,
          changed_ratio: 0,
          maximum_channel_delta: 0,
          mean_absolute_channel_delta: 0,
        });
      }
    },
  );
});

describe("PNG changed regions", () => {
  const canvas = (
    width: number,
    height: number,
    boxes: readonly (readonly [number, number, number, number])[],
  ) => {
    const pixels: number[] = [];
    for (let y = 0; y < height; y += 1)
      for (let x = 0; x < width; x += 1) {
        const inside = boxes.some(
          ([left, top, boxWidth, boxHeight]) =>
            x >= left && x < left + boxWidth && y >= top && y < top + boxHeight,
        );
        pixels.push(inside ? 0 : 255, inside ? 0 : 255, 255, 255);
      }
    return artifact(width, height, pixels);
  };

  it("reports one exact box for one changed element", () => {
    const result = compareFixture({
      before: canvas(64, 48, []),
      after: canvas(64, 48, [[20, 10, 5, 3]]),
    });
    expect(result).toMatchObject({
      status: "different",
      changed_pixels: 15,
      changed_regions: {
        cell_pixels: 16,
        total: 1,
        omitted: 0,
        items: [{ x: 20, y: 10, width: 5, height: 3, changed_pixels: 15 }],
      },
    });
    expect(result).not.toHaveProperty("diff_image");
  });

  it("joins nearby glyphs, keeps distant elements apart and sorts by box area", () => {
    const after = canvas(128, 64, [
      [4, 4, 3, 6],
      [10, 4, 3, 6],
      [16, 4, 3, 6],
      [80, 40, 20, 10],
    ]);
    const result = compareFixture({ before: canvas(128, 64, []), after });
    expect(result.status === "different" && result.changed_regions).toEqual({
      cell_pixels: 16,
      total: 2,
      omitted: 0,
      items: [
        { x: 80, y: 40, width: 20, height: 10, changed_pixels: 200 },
        { x: 4, y: 4, width: 15, height: 6, changed_pixels: 54 },
      ],
    });
    const fine = compareFixture({
      before: canvas(128, 64, []),
      after,
      region_cell_pixels: 4,
    });
    expect(
      fine.status === "different" &&
        fine.changed_regions?.items.map(({ x, width }) => [x, width]),
    ).toEqual([
      [80, 20],
      [4, 15],
    ]);
  });

  it("counts regions past max_regions and says so in limitations", () => {
    const result = compareFixture({
      before: canvas(128, 32, []),
      after: canvas(128, 32, [
        [0, 0, 4, 4],
        [40, 0, 8, 8],
        [100, 20, 2, 2],
      ]),
      max_regions: 1,
    });
    expect(result).toMatchObject({
      changed_regions: {
        total: 3,
        omitted: 2,
        items: [{ x: 40, y: 0, width: 8, height: 8, changed_pixels: 64 }],
      },
    });
    expect(result.limitations).toContain(
      "Returned the 1 largest of 3 changed regions; raise max_regions or region_cell_pixels to see the rest.",
    );
    expect(
      compareFixture({
        before: canvas(8, 8, []),
        after: canvas(8, 8, []),
      }),
    ).not.toHaveProperty("changed_regions");
  });

  it("returns a content-addressed diff image with changed pixels in red", () => {
    const result = compareFixture({
      before: canvas(6, 4, []),
      after: canvas(6, 4, [[2, 1, 2, 2]]),
      include_diff_image: true,
    });
    if (result.status !== "different" || result.diff_image === undefined)
      throw new Error("Expected a diff image");
    expect(webScreenshotDiffSchema.parse(result)).toEqual(result);
    const red = [255, 0, 0, 255];
    const grey = [254, 254, 254, 255];
    const expected: number[] = [];
    for (let y = 0; y < 4; y += 1)
      for (let x = 0; x < 6; x += 1)
        expected.push(...(x >= 2 && x < 4 && y >= 1 && y < 3 ? red : grey));
    expect(
      compareFixture({
        before: result.diff_image,
        after: artifact(6, 4, expected),
      }).status,
    ).toBe("identical");
  });
});

it("combines automatic regions and the diff PNG with duplicate selected regions", () => {
  const pixels = Array.from({ length: 256 }, () => [0, 0, 0, 255]).flat();
  const changed = [...pixels];
  changed[(1 * 16 + 1) * 4] = 255;
  changed[(14 * 16 + 14) * 4] = 255;
  const result = compareFixture({
    before: artifact(16, 16, pixels),
    after: artifact(16, 16, changed),
    regions: [
      { x: 0, y: 0, width: 4, height: 4 },
      { x: 0, y: 0, width: 4, height: 4 },
    ],
    region_cell_pixels: 4,
    max_regions: 1,
    include_diff_image: true,
  });
  expect(webScreenshotDiffSchema.safeParse(result).success).toBe(true);
  if (result.status !== "different") throw new Error("Expected changed pixels");
  expect(result.changed_pixels).toBe(2);
  expect(result.changed_bounds).toEqual({ x: 1, y: 1, width: 14, height: 14 });
  expect(result.region_diffs?.map((region) => region.changed_pixels)).toEqual([
    1, 1,
  ]);
  expect(result.changed_regions).toMatchObject({
    cell_pixels: 4,
    total: 2,
    omitted: 1,
  });
  expect(result.changed_regions?.items).toHaveLength(1);
  expect(result.diff_image?.bytes).toBeGreaterThan(0);
});

it.each([2, 6])(
  "admits diff-image memory before decoding a color-type %i PNG",
  (colorType) => {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(3000);
    header.writeUInt32BE(3000, 4);
    header[8] = 8;
    header[9] = colorType;
    const image = createWebScreenshotArtifact(
      Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk("IHDR", header),
        pngChunk("IDAT", Buffer.from([0])),
        pngChunk("IEND", Buffer.alloc(0)),
      ]),
    );
    expect(() =>
      compareFixture({ before: image, after: image, include_diff_image: true }),
    ).toThrow(AnalysisResourceConstraintError);
    expect(() =>
      compareFixture({
        before: image,
        after: image,
        include_diff_image: false,
      }),
    ).toThrow(TypeError);
  },
);

it("normalizes omitted output options like explicit defaults", () => {
  const before = artifact(1, 1, [0, 0, 0, 255]);
  const after = artifact(1, 1, [12, 0, 0, 255]);
  const {
    region_cell_pixels: _cell,
    max_regions: _count,
    include_diff_image: _image,
    ...input
  } = compareWebScreenshotsInputSchema.parse({ before, after });
  const omitted = comparePngScreenshots(input);
  expect(omitted).toEqual(compareFixture({ before, after }));
  expect(omitted).not.toHaveProperty("diff_image");
  expect(
    comparePngScreenshots({ ...input, include_diff_image: false }),
  ).toEqual(omitted);
  expect(
    comparePngScreenshots({ ...input, include_diff_image: true }),
  ).toHaveProperty("diff_image");
});
