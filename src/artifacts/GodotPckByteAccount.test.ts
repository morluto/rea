import { describe, expect, it, vi } from "vitest";
import type { GodotPckMetadata } from "../domain/formatMetadata/packageAndGameMetadata.js";
import { godotPckByteAccountLimitations } from "./GodotPckByteAccount.js";

const makeHeader = (
  overrides: Partial<GodotPckMetadata> = {},
): GodotPckMetadata => ({
  kind: "godot-pck",
  format_version: 2,
  engine_major: 4,
  engine_minor: 2,
  engine_patch: 0,
  pack_start: 0,
  pack_end: 128,
  embedded: false,
  pack_flags: 0,
  file_base: 0,
  directory_start: 96,
  declared_file_count: 1,
  directory_status: "available",
  ...overrides,
});

const sliceReader =
  (bytes: Uint8Array) =>
  (offset: number, length: number): Promise<Uint8Array> =>
    Promise.resolve(bytes.subarray(offset, offset + length));

const member = (byteOffset: number, declaredSize: number) => ({
  byteOffset,
  declaredSize,
  encrypted: false,
});

const unaccounted = (bytes: number, ranges: number, first: number) => [
  expect.stringContaining(
    `does not account for ${String(bytes)} byte(s) in ${String(ranges)} range(s) inside the pack, first at offset ${String(first)}`,
  ),
];

const filled =
  (fill: number, short = 0) =>
  (_offset: number, length: number): Promise<Uint8Array> =>
    Promise.resolve(Buffer.alloc(length - short, fill));

describe("godotPckByteAccountLimitations", () => {
  it.each([
    { directoryEnd: 101, size: 8, read: [101, 27] },
    { directoryEnd: 97, size: 16, read: [97, 15] },
  ])(
    "accepts all-zero alignment bytes after a directory ending at $directoryEnd",
    async ({ directoryEnd, size, read }) => {
      const readRange = vi.fn(filled(0));
      await expect(
        godotPckByteAccountLimitations(
          makeHeader(),
          directoryEnd,
          [member(112, size)],
          readRange,
        ),
      ).resolves.toEqual([]);
      expect(readRange.mock.calls).toEqual([read]);
    },
  );

  it.each([
    { place: "gap", nonzero: [105], bytes: 11, ranges: 1, first: 101 },
    { place: "tail", nonzero: [127], bytes: 8, ranges: 1, first: 120 },
    {
      place: "gap and tail",
      nonzero: [101, 120],
      bytes: 19,
      ranges: 2,
      first: 101,
    },
    {
      place: "15-byte gap",
      directoryEnd: 97,
      size: 16,
      nonzero: [111],
      bytes: 15,
      ranges: 1,
      first: 97,
    },
  ] as const)(
    "reports nonzero bytes in an alignment $place",
    async ({ nonzero, bytes, ranges, first, directoryEnd = 101, size = 8 }) => {
      const pack = Buffer.alloc(128, 0);
      for (const offset of nonzero) pack[offset] = 0xaa;
      await expect(
        godotPckByteAccountLimitations(
          makeHeader(),
          directoryEnd,
          [member(112, size)],
          sliceReader(pack),
        ),
      ).resolves.toEqual(unaccounted(bytes, ranges, first));
    },
  );

  it.each([
    { version: [4, 0, 0], format: 2, accepted: true },
    { version: [4, 0, 4], format: 2, accepted: true },
    { version: [4, 1, 0], format: 2, accepted: true },
    { version: [4, 1, 2], format: 2, accepted: true },
    { version: [4, 1, 3], format: 2, accepted: false },
    { version: [4, 2, 0], format: 2, accepted: false },
    { version: [3, 0, 0], format: 2, accepted: false },
    { version: [5, 0, 0], format: 2, accepted: false },
    { version: [4, 0, 0], format: 1, accepted: false },
  ] as const)(
    "treats nonzero alignment bytes from Godot $version format $format as padding: $accepted",
    async ({ version, format, accepted }) => {
      await expect(
        godotPckByteAccountLimitations(
          makeHeader({
            engine_major: version[0],
            engine_minor: version[1],
            engine_patch: version[2],
            format_version: format,
          }),
          101,
          [member(112, 8)],
          filled(0xaa),
        ),
      ).resolves.toEqual(
        accepted ? [] : [expect.stringContaining("does not account for")],
      );
    },
  );

  it("reports a gap wider than the alignment in a pack with random padding", async () => {
    await expect(
      godotPckByteAccountLimitations(
        makeHeader({ engine_minor: 0 }),
        101,
        [member(120, 8)],
        filled(0xaa),
      ),
    ).resolves.toEqual(unaccounted(19, 1, 101));
  });

  it("reports padding beyond a short read and retains the verified prefix", async () => {
    await expect(
      godotPckByteAccountLimitations(
        makeHeader(),
        101,
        [member(112, 8)],
        filled(0, 1),
      ),
    ).resolves.toEqual(unaccounted(8, 1, 120));
  });

  it.each([
    { tail: "seven zero bytes", packEnd: 247, read: filled(0), bytes: 0 },
    { tail: "a short read", packEnd: 247, read: filled(0, 1), bytes: 7 },
    { tail: "nonzero bytes", packEnd: 247, read: filled(0x41), bytes: 7 },
    { tail: "eight bytes", packEnd: 248, read: filled(0), bytes: 8 },
  ])(
    "checks an embedded v3 directory tail with $tail",
    async ({ packEnd, read, bytes }) => {
      const readRange = vi.fn(read);
      await expect(
        godotPckByteAccountLimitations(
          makeHeader({
            format_version: 3,
            embedded: true,
            pack_start: 64,
            pack_end: packEnd,
            directory_start: 184,
          }),
          240,
          [member(168, 16)],
          readRange,
        ),
      ).resolves.toEqual(bytes === 0 ? [] : unaccounted(bytes, 1, 240));
      expect(readRange).toHaveBeenCalledTimes(packEnd === 248 ? 0 : 1);
    },
  );

  it("propagates read errors without swallowing them", async () => {
    const failure = new Error("disk read failed");
    await expect(
      godotPckByteAccountLimitations(makeHeader(), 101, [member(112, 8)], () =>
        Promise.reject(failure),
      ),
    ).rejects.toBe(failure);
  });

  it.each([
    { gap: "an oversized", packEnd: 144, at: 128, bytes: 28 },
    { gap: "an unaligned", packEnd: 121, at: 105, bytes: 5 },
  ])("reports $gap gap without reading it", async ({ packEnd, at, bytes }) => {
    const readRange = vi.fn(filled(0));
    await expect(
      godotPckByteAccountLimitations(
        makeHeader({ pack_end: packEnd }),
        100,
        [member(at, 16)],
        readRange,
      ),
    ).resolves.toEqual(unaccounted(bytes, 1, 100));
    expect(readRange).not.toHaveBeenCalled();
  });
});

describe("Godot PCK padding reads", () => {
  it("checks 513 nearby gaps in three bounded reads and reports only a nonzero gap", async () => {
    const entries = Array.from({ length: 512 }, (_, index) =>
      member(112 + index * 16, 8),
    );
    const pack = Buffer.alloc(8304, 0);
    for (const entry of entries) pack[entry.byteOffset] = 0xaa;
    const readRange = vi.fn(sliceReader(pack));
    const account = () =>
      godotPckByteAccountLimitations(
        makeHeader({
          pack_end: pack.length,
          declared_file_count: entries.length,
        }),
        101,
        entries,
        readRange,
      );

    await expect(account()).resolves.toEqual([]);
    expect(readRange.mock.calls).toHaveLength(3);
    expect(readRange.mock.calls.every(([, length]) => length <= 4096)).toBe(
      true,
    );

    pack[112 + 400 * 16 + 15] = 0x2a;
    await expect(account()).resolves.toEqual(
      unaccounted(8, 1, 112 + 400 * 16 + 8),
    );
  });

  it("keeps reads narrow across a large member and preserves the first unknown offset", async () => {
    const pack = Buffer.alloc(8225, 0);
    pack[101] = 0xaa;
    const entries = [member(112, 8087), member(8208, 8)];
    const readRange = vi.fn(sliceReader(pack));

    await expect(
      godotPckByteAccountLimitations(
        makeHeader({
          pack_end: pack.length,
          declared_file_count: entries.length,
        }),
        101,
        entries,
        readRange,
      ),
    ).resolves.toEqual(unaccounted(20, 2, 101));

    expect(readRange.mock.calls).toEqual([
      [101, 11],
      [8199, 9],
    ]);
  });
});
