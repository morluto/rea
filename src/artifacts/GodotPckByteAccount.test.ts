import { describe, expect, it, vi } from "vitest";
import type { GodotPckMetadata } from "../domain/formatMetadata/packageAndGameMetadata.js";
import { godotPckByteAccountLimitations } from "./GodotPckByteAccount.js";

const makeHeader = (
  overrides: Partial<GodotPckMetadata> = {},
): GodotPckMetadata => ({
  kind: "godot-pck",
  format_version: 2,
  engine_major: 4,
  engine_minor: 0,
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

describe("godotPckByteAccountLimitations", () => {
  it("accepts all-zero 1..15 byte alignment gap and tail", async () => {
    const readRange = vi.fn(sliceReader(Buffer.alloc(128, 0)));
    const limitations = await godotPckByteAccountLimitations(
      makeHeader(),
      101,
      [{ byteOffset: 112, declaredSize: 8, encrypted: false }],
      readRange,
    );
    expect(limitations).toEqual([]);
    expect(readRange.mock.calls).toEqual([[101, 27]]);
  });

  it("reports nonzero bytes in an alignment gap", async () => {
    const pack = Buffer.alloc(128, 0);
    pack[105] = 0xaa;
    const limitations = await godotPckByteAccountLimitations(
      makeHeader(),
      101,
      [{ byteOffset: 112, declaredSize: 8, encrypted: false }],
      sliceReader(pack),
    );
    expect(limitations).toEqual([
      expect.stringContaining(
        "does not account for 11 byte(s) in 1 range(s) inside the pack, first at offset 101",
      ),
    ]);
  });

  it("reports nonzero bytes in an alignment tail", async () => {
    const pack = Buffer.alloc(128, 0);
    pack[127] = 0xbb;
    const limitations = await godotPckByteAccountLimitations(
      makeHeader(),
      101,
      [{ byteOffset: 112, declaredSize: 8, encrypted: false }],
      sliceReader(pack),
    );
    expect(limitations).toEqual([
      expect.stringContaining(
        "does not account for 8 byte(s) in 1 range(s) inside the pack, first at offset 120",
      ),
    ]);
  });

  it("reports both nonzero alignment gap and tail", async () => {
    const pack = Buffer.alloc(128, 0);
    pack[101] = 0xaa;
    pack[120] = 0xbb;
    const limitations = await godotPckByteAccountLimitations(
      makeHeader(),
      101,
      [{ byteOffset: 112, declaredSize: 8, encrypted: false }],
      sliceReader(pack),
    );
    expect(limitations).toEqual([
      expect.stringContaining(
        "does not account for 19 byte(s) in 2 range(s) inside the pack, first at offset 101",
      ),
    ]);
  });

  it.each([
    { member: 128, end: 160, fill: 0, unaccounted: null },
    { member: 128, end: 160, fill: 0xaa, unaccounted: 51 },
    { member: 144, end: 160, fill: 0, unaccounted: 43 },
    { member: 160, end: 192, fill: 0, unaccounted: 59 },
    { member: 128, end: 144, fill: 0, unaccounted: 27 },
    { member: 128, end: 168, fill: 0, unaccounted: 59 },
  ])(
    "checks the 32-byte alignment of a PCKPacker member at $member, pack end $end and fill $fill",
    async ({ member, end, fill, unaccounted }) => {
      const limitations = await godotPckByteAccountLimitations(
        makeHeader({ pack_end: end }),
        101,
        [{ byteOffset: member, declaredSize: 8, encrypted: false }],
        sliceReader(Buffer.alloc(end, fill)),
      );
      expect(limitations).toEqual(
        unaccounted === null
          ? []
          : [
              expect.stringContaining(
                `does not account for ${String(unaccounted)} byte(s)`,
              ),
            ],
      );
    },
  );

  it.each([
    { directoryStart: 192, unaccounted: null },
    { directoryStart: 176, unaccounted: 24 },
  ])(
    "takes the alignment of a format 3 pack from a directory at $directoryStart",
    async ({ directoryStart, unaccounted }) => {
      const limitations = await godotPckByteAccountLimitations(
        makeHeader({
          format_version: 3,
          directory_start: directoryStart,
          pack_end: directoryStart + 45,
        }),
        directoryStart + 45,
        [{ byteOffset: 128, declaredSize: 40, encrypted: false }],
        sliceReader(Buffer.alloc(directoryStart + 45, 0)),
      );
      expect(limitations).toEqual(
        unaccounted === null
          ? []
          : [
              expect.stringContaining(
                `does not account for ${String(unaccounted)} byte(s)`,
              ),
            ],
      );
    },
  );

  it("keeps the 16-byte limit when any member is not on a 32-byte boundary", async () => {
    const limitations = await godotPckByteAccountLimitations(
      makeHeader({ pack_end: 176 }),
      101,
      [
        { byteOffset: 112, declaredSize: 24, encrypted: false },
        { byteOffset: 160, declaredSize: 16, encrypted: false },
      ],
      sliceReader(Buffer.alloc(176, 0)),
    );
    expect(limitations).toEqual([
      expect.stringContaining(
        "does not account for 24 byte(s) in 1 range(s) inside the pack, first at offset 136",
      ),
    ]);
  });

  it("reports padding beyond a short read and retains the verified prefix", async () => {
    const limitations = await godotPckByteAccountLimitations(
      makeHeader(),
      101,
      [{ byteOffset: 112, declaredSize: 8, encrypted: false }],
      (_offset, length) => Promise.resolve(Buffer.alloc(length - 1, 0)),
    );
    expect(limitations).toEqual([
      expect.stringContaining(
        "does not account for 8 byte(s) in 1 range(s) inside the pack, first at offset 120",
      ),
    ]);
  });

  it("checks embedded v3+ directory tails for length and zero bytes", async () => {
    const header = makeHeader({
      format_version: 3,
      embedded: true,
      pack_start: 64,
      pack_end: 247,
      directory_start: 184,
    });
    const baseEntries = [
      { byteOffset: 168, declaredSize: 16, encrypted: false },
    ];
    await expect(
      godotPckByteAccountLimitations(
        header,
        240,
        baseEntries,
        (_offset, length) => Promise.resolve(Buffer.alloc(length, 0)),
      ),
    ).resolves.toEqual([]);
    const readEight = vi.fn((_offset: number, length: number) =>
      Promise.resolve(Buffer.alloc(length, 0)),
    );
    await expect(
      godotPckByteAccountLimitations(
        { ...header, pack_end: 248 },
        240,
        baseEntries,
        readEight,
      ),
    ).resolves.toEqual([
      expect.stringContaining(
        "does not account for 8 byte(s) in 1 range(s) inside the pack, first at offset 240",
      ),
    ]);
    expect(readEight).not.toHaveBeenCalled();
    await expect(
      godotPckByteAccountLimitations(
        header,
        240,
        baseEntries,
        (_offset, length) => Promise.resolve(Buffer.alloc(length - 1, 0)),
      ),
    ).resolves.toEqual([
      expect.stringContaining(
        "does not account for 7 byte(s) in 1 range(s) inside the pack, first at offset 240",
      ),
    ]);
    await expect(
      godotPckByteAccountLimitations(
        header,
        240,
        baseEntries,
        (_offset, length) => Promise.resolve(Buffer.alloc(length, 0x41)),
      ),
    ).resolves.toEqual([
      expect.stringContaining(
        "does not account for 7 byte(s) in 1 range(s) inside the pack, first at offset 240",
      ),
    ]);
  });

  it("propagates read errors without swallowing them", async () => {
    const failure = new Error("disk read failed");
    await expect(
      godotPckByteAccountLimitations(
        makeHeader(),
        101,
        [{ byteOffset: 112, declaredSize: 8, encrypted: false }],
        () => Promise.reject(failure),
      ),
    ).rejects.toBe(failure);
  });

  it("accepts a 15-byte all-zero alignment gap and reports a 15-byte nonzero gap", async () => {
    const readZero = vi.fn(sliceReader(Buffer.alloc(128, 0)));
    await expect(
      godotPckByteAccountLimitations(
        makeHeader(),
        97,
        [{ byteOffset: 112, declaredSize: 16, encrypted: false }],
        readZero,
      ),
    ).resolves.toEqual([]);
    expect(readZero.mock.calls).toEqual([[97, 15]]);
    const nonzero = Buffer.alloc(128, 0);
    nonzero[111] = 0x55;
    await expect(
      godotPckByteAccountLimitations(
        makeHeader(),
        97,
        [{ byteOffset: 112, declaredSize: 16, encrypted: false }],
        sliceReader(nonzero),
      ),
    ).resolves.toEqual([
      expect.stringContaining(
        "does not account for 15 byte(s) in 1 range(s) inside the pack, first at offset 97",
      ),
    ]);
  });

  it("reports unaligned or oversized gaps without reading them", async () => {
    const readOversized = vi.fn(sliceReader(Buffer.alloc(160, 0)));
    const oversized = await godotPckByteAccountLimitations(
      makeHeader({ pack_end: 144 }),
      100,
      [{ byteOffset: 128, declaredSize: 16, encrypted: false }],
      readOversized,
    );
    expect(readOversized).not.toHaveBeenCalled();
    expect(oversized).toEqual([
      expect.stringContaining(
        "does not account for 28 byte(s) in 1 range(s) inside the pack, first at offset 100",
      ),
    ]);
    const readUnaligned = vi.fn(sliceReader(Buffer.alloc(128, 0)));
    const unaligned = await godotPckByteAccountLimitations(
      makeHeader({ pack_end: 121 }),
      100,
      [{ byteOffset: 105, declaredSize: 16, encrypted: false }],
      readUnaligned,
    );
    expect(readUnaligned).not.toHaveBeenCalled();
    expect(unaligned).toEqual([
      expect.stringContaining(
        "does not account for 5 byte(s) in 1 range(s) inside the pack, first at offset 100",
      ),
    ]);
  });
});

describe("Godot PCK padding reads", () => {
  it("checks 513 nearby gaps in three bounded reads and ignores member bytes", async () => {
    const entries = Array.from({ length: 512 }, (_, index) => ({
      byteOffset: 112 + index * 16,
      declaredSize: 8,
      encrypted: false,
    }));
    const pack = Buffer.alloc(8304, 0);
    for (const entry of entries) pack[entry.byteOffset] = 0xaa;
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
    ).resolves.toEqual([]);

    expect(readRange.mock.calls).toHaveLength(3);
    expect(readRange.mock.calls.every(([, length]) => length <= 4096)).toBe(
      true,
    );
  });

  it("keeps reads narrow across a large member and preserves the first unknown offset", async () => {
    const pack = Buffer.alloc(8225, 0);
    pack[101] = 0xaa;
    const entries = [
      { byteOffset: 112, declaredSize: 8087, encrypted: false },
      { byteOffset: 8208, declaredSize: 8, encrypted: false },
    ];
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
    ).resolves.toEqual([
      expect.stringContaining(
        "does not account for 20 byte(s) in 2 range(s) inside the pack, first at offset 101",
      ),
    ]);

    expect(readRange.mock.calls).toEqual([
      [101, 11],
      [8199, 9],
    ]);
  });

  it("shares a bounded read across nearby alignment gaps", async () => {
    const memberCount = 200;
    const start = 112;
    const entries = Array.from({ length: memberCount }, (_, index) => ({
      byteOffset: start + index * 16,
      declaredSize: 1,
      encrypted: false,
    }));
    const packEnd = start + memberCount * 16;
    const pack = Buffer.alloc(packEnd, 0);
    const header = makeHeader({
      pack_end: packEnd,
      declared_file_count: memberCount,
    });
    const cleanRead = vi.fn(sliceReader(pack));
    await expect(
      godotPckByteAccountLimitations(header, 100, entries, cleanRead),
    ).resolves.toEqual([]);
    expect(cleanRead.mock.calls.length).toBeLessThanOrEqual(3);

    const dirtyPack = Buffer.from(pack);
    dirtyPack[start + 150 * 16 + 7] = 0x2a;
    await expect(
      godotPckByteAccountLimitations(
        header,
        100,
        entries,
        sliceReader(dirtyPack),
      ),
    ).resolves.toEqual([
      expect.stringContaining(
        `does not account for 15 byte(s) in 1 range(s) inside the pack, first at offset ${String(start + 150 * 16 + 1)}`,
      ),
    ]);
  });
});
