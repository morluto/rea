import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";

import {
  BEKEN_RBL_HEADER_SIZE,
  FNV1A_32_OFFSET_BASIS,
  fnv1a32,
  hasBekenRblMagic,
  parseBekenRblHeader,
  updateFnv1a32,
} from "./bekenRbl.js";
import { buildBekenRblImage } from "./bekenRbl.fixture.js";

describe("beken-rbl domain parser", () => {
  it("recognizes full magic and 3-byte cut magic while rejecting shorter or unrelated prefixes", () => {
    expect(hasBekenRblMagic(buildBekenRblImage(), 104)).toBe(true);
    expect(hasBekenRblMagic(Buffer.from([0x52, 0x42, 0x4c, 0x00]), 4)).toBe(
      true,
    );
    expect(hasBekenRblMagic(Buffer.from([0x52, 0x42, 0x4c]), 3)).toBe(true);
    expect(hasBekenRblMagic(Buffer.from([0x52, 0x42, 0x4c]), 16)).toBe(false);
    expect(hasBekenRblMagic(Buffer.from([0x52, 0x42]), 2)).toBe(false);
    expect(hasBekenRblMagic(Buffer.from([0x52]), 1)).toBe(false);
    expect(hasBekenRblMagic(Buffer.from("RIFF"), 4)).toBe(false);
  });

  it.each([
    { input: "", expected: 0x811c_9dc5 },
    { input: "a", expected: 0xe40c_292c },
    { input: "foobar", expected: 0xbf9c_f968 },
    { input: "123456789", expected: 0xbb86_b11c },
  ] as const)(
    "matches independent FNV-1a 32-bit known-answer vector for %j",
    ({ input, expected }) => {
      const data = Buffer.from(input, "utf8");
      expect(fnv1a32(data)).toBe(expected);
      let state = FNV1A_32_OFFSET_BASIS;
      const split = Math.floor(data.length / 2);
      state = updateFnv1a32(state, data.subarray(0, split));
      state = updateFnv1a32(state, data.subarray(split));
      expect(state).toBe(expected);
    },
  );

  it("parses a plain 96-byte header and validates header CRC-32", () => {
    const payload = Buffer.from("hello-bk7231");
    const image = buildBekenRblImage({
      timestamp: 1_712_345_678,
      name: "app",
      version: "2.3.4",
      sn: "BK7231N-0001",
      payload,
    });
    const parsed = parseBekenRblHeader(image);
    expect(parsed).toEqual({
      ok: true,
      value: {
        algo: 0,
        encryptionId: 0,
        encryption: "none",
        compressionId: 0,
        compression: "none",
        unknownAlgoBits: 0,
        encrypted: false,
        compressed: false,
        timestamp: 1_712_345_678,
        name: "app",
        version: "2.3.4",
        sn: "BK7231N-0001",
        payloadCrc32: crc32(payload) >>> 0,
        rawHash: fnv1a32(payload),
        rawSize: payload.length,
        packageSize: payload.length,
        headerCrc32: crc32(image.subarray(0, 92)) >>> 0,
        computedHeaderCrc32: crc32(image.subarray(0, 92)) >>> 0,
      },
    });
  });

  it.each([
    { encryptionId: 0, expected: "none", encrypted: false },
    { encryptionId: 1, expected: "xor", encrypted: true },
    { encryptionId: 2, expected: "aes256", encrypted: true },
    { encryptionId: 9, expected: "unknown", encrypted: true },
  ] as const)(
    "decodes encryption id $encryptionId as $expected",
    ({ encryptionId, expected, encrypted }) => {
      const image = buildBekenRblImage({ encryptionId });
      const parsed = parseBekenRblHeader(image);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.value.encryptionId).toBe(encryptionId);
      expect(parsed.value.encryption).toBe(expected);
      expect(parsed.value.encrypted).toBe(encrypted);
    },
  );

  it.each([
    { compressionId: 0, expected: "none", compressed: false },
    { compressionId: 1, expected: "gzip", compressed: true },
    { compressionId: 2, expected: "quicklz", compressed: true },
    { compressionId: 3, expected: "fastlz", compressed: true },
    { compressionId: 7, expected: "unknown", compressed: true },
  ] as const)(
    "decodes compression id $compressionId as $expected",
    ({ compressionId, expected, compressed }) => {
      const image = buildBekenRblImage({ compressionId });
      const parsed = parseBekenRblHeader(image);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.value.compressionId).toBe(compressionId);
      expect(parsed.value.compression).toBe(expected);
      expect(parsed.value.compressed).toBe(compressed);
    },
  );

  it("preserves nonzero upper algorithm bits and padded plain sizes", () => {
    const image = buildBekenRblImage({
      unknownAlgoBits: 0x1234,
      rawSize: 4,
      packageSize: 16,
      payload: Buffer.alloc(16, 0xaa),
    });
    const parsed = parseBekenRblHeader(image);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.unknownAlgoBits).toBe(0x1234);
    expect(parsed.value.algo).toBe(0x1234_0000);
    expect(parsed.value.rawSize).toBe(4);
    expect(parsed.value.packageSize).toBe(16);
  });

  it("reports header CRC-32 mismatches without throwing", () => {
    const image = buildBekenRblImage({ headerCrc32: 0xdead_beef });
    const parsed = parseBekenRblHeader(image);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.headerCrc32).toBe(0xdead_beef);
    expect(parsed.value.computedHeaderCrc32).not.toBe(0xdead_beef);
  });

  it("allows compressed images where size_raw exceeds size_package", () => {
    const image = buildBekenRblImage({
      compressionId: 1,
      rawSize: 2048,
      packageSize: 16,
      payload: Buffer.alloc(16, 0x1f),
    });
    expect(parseBekenRblHeader(image).ok).toBe(true);
  });

  it("rejects truncated headers, wrong magic, plain size_raw > size_package, and invalid UTF-8 strings", () => {
    expect(parseBekenRblHeader(Buffer.alloc(40))).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "truncated",
          format: "beken-rbl",
          offset: 0,
          field: "rbl_header",
          extent: {
            availableBytes: 40,
            requiredBytes: BEKEN_RBL_HEADER_SIZE,
          },
        },
      },
    });

    expect(
      parseBekenRblHeader(buildBekenRblImage({ magic: Buffer.from("NOPE") })),
    ).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "malformed",
          format: "beken-rbl",
          offset: 0,
          field: "magic",
        },
      },
    });

    expect(
      parseBekenRblHeader(
        buildBekenRblImage({
          rawSize: 32,
          packageSize: 8,
          payload: Buffer.alloc(8),
        }),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "malformed",
          format: "beken-rbl",
          offset: 0x54,
          field: "size_raw",
        },
      },
    });

    for (const [key, offset, field] of [
      ["name", 0x0c, "name"],
      ["version", 0x1c, "version"],
      ["sn", 0x34, "sn"],
    ] as const) {
      const invalidUtf8 = Buffer.from([0xff, 0xfe, 0x00]);
      const image = buildBekenRblImage({ [key]: invalidUtf8 });
      expect(parseBekenRblHeader(image)).toMatchObject({
        ok: false,
        error: {
          failure: {
            kind: "malformed",
            format: "beken-rbl",
            offset,
            field,
          },
        },
      });
    }
  });
});
