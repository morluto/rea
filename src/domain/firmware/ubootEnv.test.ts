import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseUbootEnvBlock } from "./ubootEnv.js";

const buildEnvBlock = (
  entries: readonly (string | Uint8Array)[],
  {
    dataLength = 64,
    endian = "little",
    redundant = false,
    flags = 0x01,
    terminated = true,
    corruptCrc = false,
    padByte = 0x00,
  }: {
    readonly dataLength?: number;
    readonly endian?: "little" | "big";
    readonly redundant?: boolean;
    readonly flags?: number;
    readonly terminated?: boolean;
    readonly corruptCrc?: boolean;
    readonly padByte?: number;
  } = {},
): Buffer => {
  const headerBytes = redundant ? 5 : 4;
  const data = Buffer.alloc(dataLength, padByte);
  let cursor = 0;
  for (const entry of entries) {
    const raw = typeof entry === "string" ? Buffer.from(entry, "utf8") : entry;
    data.set(raw, cursor);
    cursor += raw.length;
    if (cursor < data.length) data[cursor++] = 0x00;
  }
  if (terminated && cursor < data.length) data[cursor] = 0x00;

  const out = Buffer.alloc(headerBytes + dataLength);
  const checksum = corruptCrc
    ? (crc32(data) ^ 0xff) >>> 0
    : crc32(data) >>> 0;
  if (endian === "little") out.writeUInt32LE(checksum, 0);
  else out.writeUInt32BE(checksum, 0);
  if (redundant) out.writeUInt8(flags, 4);
  data.copy(out, headerBytes);
  return out;
};

describe("parseUbootEnvBlock", () => {
  it("verifies little-endian CRC32 and parses variables, offsets, padding, and secret hints", () => {
    const prefix = Buffer.alloc(16, 0xaa);
    const block = buildEnvBlock(
      ["bootcmd=run distro_bootcmd", "api_key=demo", "dup=first", "dup=second"],
      { dataLength: 80, endian: "little", padByte: 0xff },
    );
    const dump = Buffer.concat([prefix, block, Buffer.alloc(8, 0x55)]);

    const parsed = parseUbootEnvBlock(dump, {
      offset: prefix.length,
      size: block.length,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.block.crcOffset).toBe(16);
    expect(parsed.block.dataOffset).toBe(20);
    expect(parsed.block.dataLength).toBe(80);
    expect(parsed.block.redundant).toBe(false);
    expect(parsed.block.flagsOffset).toBeNull();
    expect(parsed.block.flags).toBeNull();
    expect(parsed.block.verification).toEqual({
      status: "verified",
      endianness: "little",
    });
    expect(parsed.block.coverage).toBe("complete");
    expect(parsed.block.variables).toEqual([
      {
        offset: 20,
        length: "bootcmd=run distro_bootcmd".length,
        name: { text: "bootcmd", nonUtf8: false },
        value: { text: "run distro_bootcmd", nonUtf8: false },
        hasEquals: true,
        secretHint: false,
      },
      {
        offset: 47,
        length: "api_key=demo".length,
        name: { text: "api_key", nonUtf8: false },
        value: { text: "demo", nonUtf8: false },
        hasEquals: true,
        secretHint: true,
      },
      {
        offset: 60,
        length: "dup=first".length,
        name: { text: "dup", nonUtf8: false },
        value: { text: "first", nonUtf8: false },
        hasEquals: true,
        secretHint: false,
      },
      {
        offset: 70,
        length: "dup=second".length,
        name: { text: "dup", nonUtf8: false },
        value: { text: "second", nonUtf8: false },
        hasEquals: true,
        secretHint: false,
      },
    ]);
    expect(parsed.block.terminatorOffset).toBe(81);
    expect(parsed.block.paddingBytes).toBe(18);
  });

  it("verifies big-endian redundant blocks and preserves the flags byte", () => {
    const block = buildEnvBlock(["bootargs=console=ttyS0"], {
      dataLength: 32,
      endian: "big",
      redundant: true,
      flags: 0x07,
    });
    const parsed = parseUbootEnvBlock(block, { redundant: true });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.block.verification).toEqual({
      status: "verified",
      endianness: "big",
    });
    expect(parsed.block.flagsOffset).toBe(4);
    expect(parsed.block.flags).toBe(0x07);
    expect(parsed.block.dataOffset).toBe(5);
    expect(parsed.block.variables).toHaveLength(1);
  });

  it("still parses variables when the CRC mismatches and marks the block unverified", () => {
    const block = buildEnvBlock(["ethaddr=02:00:00:00:00:01"], {
      corruptCrc: true,
    });
    const parsed = parseUbootEnvBlock(block);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.block.verification).toEqual({ status: "mismatch" });
    expect(parsed.block.storedCrcLe).not.toBe(parsed.block.computedCrc);
    expect(parsed.block.storedCrcBe).not.toBe(parsed.block.computedCrc);
    expect(parsed.block.variables[0]?.name).toEqual({
      text: "ethaddr",
      nonUtf8: false,
    });
  });

  it("returns invalid UTF-8 names and values as hex", () => {
    const raw = Buffer.from([0xff, 0xfe, 0x3d, 0x80, 0x81]);
    const block = buildEnvBlock([raw], { dataLength: 16 });
    const parsed = parseUbootEnvBlock(block);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.block.variables[0]).toEqual({
      offset: 4,
      length: 5,
      name: { hex: "fffe", nonUtf8: true },
      value: { hex: "8081", nonUtf8: true },
      hasEquals: true,
      secretHint: false,
    });
  });

  it("reports missing terminator, variable limits, and entries without '='", () => {
    const noTerm = buildEnvBlock(["a=1", "bare_tail"], {
      dataLength: 13,
      terminated: false,
    });
    const parsedNoTerm = parseUbootEnvBlock(noTerm);
    expect(parsedNoTerm.ok).toBe(true);
    if (!parsedNoTerm.ok) return;
    expect(parsedNoTerm.block.coverage).toBe("missing-terminator");
    expect(parsedNoTerm.block.terminatorOffset).toBeNull();
    expect(parsedNoTerm.block.variables).toHaveLength(1);
    expect(parsedNoTerm.block.variables[0]).toMatchObject({
      name: { text: "a", nonUtf8: false },
      value: { text: "1", nonUtf8: false },
    });

    const limited = buildEnvBlock(["a=1", "b=2", "c=3"], { dataLength: 32 });
    const parsedLimited = parseUbootEnvBlock(limited, { maxVariables: 2 });
    expect(parsedLimited.ok).toBe(true);
    if (!parsedLimited.ok) return;
    expect(parsedLimited.block.coverage).toBe("limit-reached");
    expect(parsedLimited.block.variables).toHaveLength(2);

    const bare = buildEnvBlock(["flagonly"], { dataLength: 16 });
    const parsedBare = parseUbootEnvBlock(bare);
    expect(parsedBare.ok).toBe(true);
    if (!parsedBare.ok) return;
    expect(parsedBare.block.variables[0]).toMatchObject({
      name: { text: "flagonly", nonUtf8: false },
      value: { text: "", nonUtf8: false },
      hasEquals: false,
    });
  });

  it("reports palindromic CRCs as ambiguous instead of picking a byte order", () => {
    // Empty data has CRC32 0x00000000, which reads the same in both byte orders.
    const empty = Buffer.alloc(4, 0x00);
    const parsed = parseUbootEnvBlock(empty);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.block.computedCrc).toBe(0);
    expect(parsed.block.verification).toEqual({
      status: "verified",
      endianness: "ambiguous",
    });
    expect(parsed.block.coverage).toBe("missing-terminator");
    expect(parsed.block.variables).toEqual([]);
  });

  it("rejects out-of-range offsets, truncated headers, and oversized data lengths", () => {
    expect(parseUbootEnvBlock(Buffer.alloc(3))).toMatchObject({
      ok: false,
      reason: "truncated-header",
    });
    expect(
      parseUbootEnvBlock(Buffer.alloc(4), { redundant: true }),
    ).toMatchObject({ ok: false, reason: "truncated-header" });
    expect(parseUbootEnvBlock(Buffer.alloc(16), { offset: 20 })).toMatchObject({
      ok: false,
      reason: "invalid-range",
    });
    expect(
      parseUbootEnvBlock(Buffer.alloc(16), { offset: 8, size: 12 }),
    ).toMatchObject({ ok: false, reason: "invalid-range" });
    expect(
      parseUbootEnvBlock(Buffer.alloc(32), { maxDataBytes: 8 }),
    ).toMatchObject({ ok: false, reason: "data-size-exceeded" });
    expect(
      parseUbootEnvBlock(Buffer.alloc(16), {
        offset: 8,
        size: Number.MAX_SAFE_INTEGER,
      }),
    ).toMatchObject({ ok: false, reason: "invalid-range" });
    expect(
      parseUbootEnvBlock(Buffer.alloc(16), { maxVariables: -1 }),
    ).toMatchObject({ ok: false, reason: "invalid-range" });
    expect(
      parseUbootEnvBlock(Buffer.alloc(16), { maxDataBytes: Number.NaN }),
    ).toMatchObject({ ok: false, reason: "invalid-range" });
  });
});
