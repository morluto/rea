import { zstdByteFrame } from "../../../tests/fixtures/zstandardByteFrame.js";
import { constants, zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  MAXIMUM_ZSTD_MAX_FRAMES,
  MINIMUM_ZSTD_MAX_FRAMES,
  DEFAULT_ZSTD_MAX_FRAMES,
} from "../analysisResourceLimits.js";
import { ConfigurationError } from "../configurationErrors.js";
import {
  decodeZstandardFrames,
  decodeZstandardFramesCooperative,
  ownedZstandardBytes,
  zstandardDecodedLength,
} from "./zstandardExactFrame.js";
import {
  resolveZstandardFrameAllowance,
  ZSTD_MAX_FRAMES_ENVIRONMENT,
  ZSTD_MAX_FRAMES_SETTING,
} from "./zstandardFrameAllowance.js";

const repeat = (frame: Buffer, count: number): Buffer => {
  const bytes = Buffer.alloc(frame.length * count);
  for (let index = 0; index < count; index += 1)
    frame.copy(bytes, index * frame.length);
  return bytes;
};

const skippable = (payload: Buffer, magic = 0x184d2a50): Buffer => {
  const bytes = Buffer.alloc(8 + payload.length);
  bytes.writeUInt32LE(magic, 0);
  bytes.writeUInt32LE(payload.length, 4);
  payload.copy(bytes, 8);
  return bytes;
};

const allowance = (
  maxFrames: number,
  source: "default" | "setting" | "runtime",
) => ({ maxFrames, source });

it("yields again after the last frame-by-frame decode before success", async () => {
  let pauses = 0;
  const controller = new AbortController();
  const pending = decodeZstandardFramesCooperative(
    zstdByteFrame(0x61),
    {},
    async () => {
      pauses += 1;
      if (pauses === 1) {
        controller.abort();
        return;
      }
      if (controller.signal.aborted)
        throw Object.assign(new Error("cancelled"), { reason: "cancelled" });
    },
  );
  await expect(pending).rejects.toMatchObject({ reason: "cancelled" });
  expect(pauses).toBe(2);
});

it("observes cancellation while admitting a multi-block frame", async () => {
  const first = Buffer.concat([
    Buffer.from("28b52ffd0050", "hex"),
    repeat(Buffer.of(0x08, 0, 0, 0x61), 32),
    Buffer.of(0x09, 0, 0, 0x61),
  ]);
  const bytes = Buffer.concat([first, zstdByteFrame(0x62)]);
  const options = { allowance: allowance(1, "runtime") };
  const stopped = new Error("cancelled");
  await expect(
    decodeZstandardFramesCooperative(bytes, options, async () => {
      throw stopped;
    }),
  ).rejects.toBe(stopped);
  await expect(
    decodeZstandardFramesCooperative(bytes, options, async () => {}),
  ).resolves.toMatchObject({
    reason: "work_limit",
    offset: first.length,
    setting: "zstd.max_frames",
    value: 1,
    source: "runtime",
  });
});

it("keeps bytes that resemble a partial marker inside a complete frame", () => {
  const first = zstdByteFrame(0x28);
  const bytes = Buffer.concat([first, skippable(Buffer.of(0x5f, 0x2a, 0x4d))]);
  for (const frame of [first, bytes]) {
    expect(zstandardDecodedLength(frame, frame.length)).toEqual({
      ok: true,
      value: frame.length,
    });
  }
});

describe("exact Zstandard frames", () => {
  it("accepts concatenated frames and skippable frames", () => {
    const first = zstdByteFrame(0x61);
    const second = zstdByteFrame(0x62);
    const skip = skippable(Buffer.from("skip"), 0x184d2a5f);
    const bytes = Buffer.concat([
      skip,
      first,
      skippable(Buffer.alloc(0)),
      second,
    ]);
    const decoded = decodeZstandardFrames(bytes, {
      allowance: allowance(8, "default"),
    });
    expect(decoded).toMatchObject({
      ok: true,
      consumedBytes: bytes.length,
      frames: 4,
    });
    if (!decoded.ok) return;
    expect([...decoded.bytes]).toEqual([0x61, 0x62]);
  });

  it.each([
    [
      "frame header",
      (frame: Buffer) => frame.subarray(0, 5),
      "truncated_frame_header",
    ],
    ["block", (frame: Buffer) => frame.subarray(0, -1), "truncated_block"],
  ] as const)("rejects a truncated %s", (_label, trim, reason) => {
    expect(decodeZstandardFrames(trim(zstdByteFrame(0x61)))).toMatchObject({
      ok: false,
      reason,
      offset: expect.any(Number),
    });
  });

  it("rejects a truncated checksum and a wrong checksum separately", () => {
    const frame = zstdCompressSync(Buffer.from("hello zstd checksum"), {
      params: { [constants.ZSTD_c_checksumFlag]: 1 },
    });
    expect(decodeZstandardFrames(frame.subarray(0, -1))).toMatchObject({
      ok: false,
      reason: "truncated_checksum",
    });
    const wrong = Buffer.from(frame);
    const last = wrong.length - 1;
    wrong.writeUInt8(wrong.readUInt8(last) ^ 0xff, last);
    expect(decodeZstandardFrames(wrong)).toMatchObject({
      ok: false,
      reason: "malformed",
      code: "ZSTD_error_checksum_wrong",
    });
    expect(decodeZstandardFrames(frame)).toMatchObject({ ok: true });
  });

  it("rejects trailing garbage and a partial next-frame magic", () => {
    const frame = zstdByteFrame(0x61);
    expect(
      decodeZstandardFrames(Buffer.concat([frame, Buffer.from("CCOB")])),
    ).toMatchObject({
      ok: false,
      reason: "trailing_bytes",
      offset: frame.length,
    });
    expect(
      decodeZstandardFrames(
        Buffer.concat([frame, Buffer.of(0x28, 0xb5, 0x2f)]),
      ),
    ).toMatchObject({ ok: false, reason: "trailing_bytes" });
    expect(
      decodeZstandardFrames(
        Buffer.concat([frame, Buffer.of(0x28, 0xb5, 0x2f, 0xfd)]),
      ),
    ).toMatchObject({ ok: false, reason: "truncated_frame_header" });
  });

  it("stops a prefix at the first non-frame byte and reports inputExhausted", async () => {
    const frame = zstdByteFrame(0x61);
    const suffix = Buffer.from("CCOB");
    const input = Buffer.concat([frame, suffix]);
    const options = { mode: "prefix" } as const;
    const expected = {
      ok: true,
      bytes: Buffer.from("a"),
      consumedBytes: frame.length,
      frames: 1,
      inputExhausted: false,
    };
    expect(decodeZstandardFrames(input, options)).toMatchObject(expected);
    await expect(
      decodeZstandardFramesCooperative(input, options, async () => {}),
    ).resolves.toMatchObject(expected);

    for (const tail of [
      Buffer.alloc(0),
      Buffer.of(0x28),
      Buffer.of(0x28, 0xb5),
      Buffer.of(0x28, 0xb5, 0x2f),
      Buffer.of(0x50),
      Buffer.of(0x5f, 0x2a),
      Buffer.of(0x50, 0x2a, 0x4d),
    ]) {
      const sample = Buffer.concat([frame, tail]);
      const expectedExhausted = {
        ok: true,
        consumedBytes: frame.length,
        inputExhausted: true,
      };
      expect(decodeZstandardFrames(sample, options)).toMatchObject(
        expectedExhausted,
      );
      await expect(
        decodeZstandardFramesCooperative(sample, options, async () => {}),
      ).resolves.toMatchObject(expectedExhausted);
    }
    for (const nonMagic of [
      Buffer.of(0x00),
      Buffer.of(0x43, 0x43),
      Buffer.of(0x28, 0xb5, 0x00),
      Buffer.of(0x50, 0x2a, 0x00),
    ]) {
      const sample = Buffer.concat([frame, nonMagic]);
      const expectedComplete = {
        ok: true,
        consumedBytes: frame.length,
        inputExhausted: false,
      };
      expect(decodeZstandardFrames(sample, options)).toMatchObject(
        expectedComplete,
      );
      await expect(
        decodeZstandardFramesCooperative(sample, options, async () => {}),
      ).resolves.toMatchObject(expectedComplete);
    }
    const oneFrameOptions = {
      mode: "prefix",
      allowance: allowance(1, "runtime"),
    } as const;
    expect(
      decodeZstandardFrames(
        Buffer.concat([frame, Buffer.of(0x28, 0xb5)]),
        oneFrameOptions,
      ),
    ).toMatchObject({
      ok: true,
      consumedBytes: frame.length,
      inputExhausted: true,
    });
    expect(
      decodeZstandardFrames(
        Buffer.concat([frame, Buffer.of(0x43, 0x43)]),
        oneFrameOptions,
      ),
    ).toMatchObject({
      ok: true,
      consumedBytes: frame.length,
      inputExhausted: false,
    });
  });

  it("refuses 65536 productive frames on the work allowance", () => {
    const count = 65_536;
    const frame = zstdByteFrame(0x61);
    const bytes = repeat(frame, count);
    expect(
      decodeZstandardFrames(bytes, {
        maxOutputLength: count,
        allowance: allowance(count - 1, "setting"),
      }),
    ).toMatchObject({
      ok: false,
      reason: "work_limit",
      setting: ZSTD_MAX_FRAMES_SETTING,
      value: count - 1,
      source: "setting",
      minimum: MINIMUM_ZSTD_MAX_FRAMES,
      maximum: MAXIMUM_ZSTD_MAX_FRAMES,
    });
    const decoded = decodeZstandardFrames(bytes, {
      maxOutputLength: count,
      allowance: allowance(count, "runtime"),
    });
    expect(decoded).toMatchObject({
      ok: true,
      frames: count,
      consumedBytes: bytes.length,
    });
    if (!decoded.ok) return;
    expect(decoded.bytes.length).toBe(count);
    expect(decoded.bytes[0]).toBe(0x61);
    expect(decoded.bytes[count - 1]).toBe(0x61);
  });
});

it("does not retain a decoder chunk behind a short frame", () => {
  const backing = Buffer.alloc(16 * 1024, 0x61);
  const slice = backing.subarray(0, 1);
  const owned = ownedZstandardBytes(slice);
  expect(owned.length).toBe(1);
  expect(owned[0]).toBe(0x61);
  expect(owned.buffer).not.toBe(backing.buffer);
  const exact = Buffer.allocUnsafeSlow(1);
  exact[0] = 0x62;
  expect(ownedZstandardBytes(exact)).toBe(exact);
});

describe("Zstandard frame header widths", () => {
  const magic = (bytes: number[]) =>
    Buffer.from([0x28, 0xb5, 0x2f, 0xfd, ...bytes]);
  const decode = (bytes: Buffer) =>
    decodeZstandardFrames(bytes, {
      allowance: allowance(8, "default"),
    });

  it("accepts content-size, window, dictionary-id, and RLE frames", () => {
    const fcs4 = magic([0xa0, 1, 0, 0, 0, 0x09, 0, 0, 0x41]);
    const fcs8 = magic([0xe0, 1, 0, 0, 0, 0, 0, 0, 0, 0x09, 0, 0, 0x41]);
    const fcs2 = Buffer.alloc(10 + 256);
    fcs2.writeUInt32LE(0xfd2fb528, 0);
    fcs2[4] = 0x60;
    fcs2.writeUInt16LE(0, 5);
    fcs2.writeUIntLE(1 | (256 << 3), 7, 3);
    fcs2.fill(0x42, 10);
    const windowed = magic([0x00, 0x50, 0x01, 0, 0]);
    const dictionary1 = magic([0x21, 0x00, 0x00, 0x01, 0, 0]);
    const dictionary2 = magic([0x22, 0, 0, 0x00, 0x01, 0, 0]);
    const dictionary4 = magic([0x23, 0, 0, 0, 0, 0x00, 0x01, 0, 0]);
    const rle = magic([0x20, 0x04, 0x23, 0, 0, 0x41]);
    for (const [frame, expected] of [
      [fcs4, "A"],
      [fcs8, "A"],
      [fcs2, "B".repeat(256)],
      [rle, "AAAA"],
      [windowed, ""],
      [dictionary1, ""],
      [dictionary2, ""],
      [dictionary4, ""],
    ] as const) {
      const result = decode(frame);
      if (!result.ok) throw new Error(result.reason);
      expect(result.frames).toBe(1);
      expect(
        result.bytes.equals(Buffer.from(expected)),
        frame.toString("hex"),
      ).toBe(true);
    }
  });

  it.each([
    ["content size", () => magic([0xa0, 1, 0]), "truncated_frame_header"],
    [
      "eight-byte content size",
      () => magic([0xe0, 1, 0, 0, 0]),
      "truncated_frame_header",
    ],
    ["window descriptor", () => magic([0x00]), "truncated_frame_header"],
    ["one-byte dictionary id", () => magic([0x21]), "truncated_frame_header"],
    [
      "two-byte dictionary id",
      () => magic([0x22, 0]),
      "truncated_frame_header",
    ],
    [
      "four-byte dictionary id",
      () => magic([0x23, 0, 0]),
      "truncated_frame_header",
    ],
    ["RLE block", () => magic([0x20, 0x04, 0x23, 0, 0]), "truncated_block"],
  ] as const)("rejects a truncated %s", (_label, frame, reason) => {
    expect(decode(frame())).toMatchObject({ ok: false, reason });
  });
});

describe("zstd.max_frames allowance", () => {
  it("resolves default, launch, and runtime sources", () => {
    expect(resolveZstandardFrameAllowance({})).toEqual({
      ok: true,
      value: { maxFrames: DEFAULT_ZSTD_MAX_FRAMES, source: "default" },
    });
    expect(
      resolveZstandardFrameAllowance({ [ZSTD_MAX_FRAMES_ENVIRONMENT]: "8" }),
    ).toEqual({ ok: true, value: { maxFrames: 8, source: "setting" } });
    expect(resolveZstandardFrameAllowance({}, 3)).toEqual({
      ok: true,
      value: { maxFrames: 3, source: "runtime" },
    });
    const invalid = resolveZstandardFrameAllowance({
      [ZSTD_MAX_FRAMES_ENVIRONMENT]: "0",
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error).toBeInstanceOf(ConfigurationError);
    const above = resolveZstandardFrameAllowance({
      [ZSTD_MAX_FRAMES_ENVIRONMENT]: String(MAXIMUM_ZSTD_MAX_FRAMES + 1),
    });
    expect(above.ok).toBe(false);
  });
});
