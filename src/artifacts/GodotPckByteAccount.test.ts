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
    expect(readRange.mock.calls).toEqual([
      [101, 11],
      [120, 8],
    ]);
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

  it("treats short reads as unaccounted bytes", async () => {
    const limitations = await godotPckByteAccountLimitations(
      makeHeader(),
      101,
      [{ byteOffset: 112, declaredSize: 8, encrypted: false }],
      (_offset, length) => Promise.resolve(Buffer.alloc(length - 1, 0)),
    );
    expect(limitations).toEqual([
      expect.stringContaining(
        "does not account for 19 byte(s) in 2 range(s) inside the pack, first at offset 101",
      ),
    ]);
  });

  it("checks embedded v3+ directory tails for length and zero bytes", async () => {
    const header = makeHeader({
      format_version: 3,
      embedded: true,
      pack_start: 64,
      pack_end: 244,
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
    await expect(
      godotPckByteAccountLimitations(
        header,
        240,
        baseEntries,
        (_offset, length) => Promise.resolve(Buffer.alloc(length - 1, 0)),
      ),
    ).resolves.toEqual([
      expect.stringContaining(
        "does not account for 4 byte(s) in 1 range(s) inside the pack, first at offset 240",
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
        "does not account for 4 byte(s) in 1 range(s) inside the pack, first at offset 240",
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

  it("reports unaligned or oversized gaps without reading them", async () => {
    const readRange = vi.fn(sliceReader(Buffer.alloc(160, 0)));
    const limitations = await godotPckByteAccountLimitations(
      makeHeader({ pack_end: 144 }),
      100,
      [{ byteOffset: 128, declaredSize: 16, encrypted: false }],
      readRange,
    );
    expect(readRange).not.toHaveBeenCalled();
    expect(limitations).toEqual([
      expect.stringContaining(
        "does not account for 28 byte(s) in 1 range(s) inside the pack, first at offset 100",
      ),
    ]);
  });
});
