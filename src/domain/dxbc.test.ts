import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { dxbcFixture } from "./dxbc.fixture.js";
import { parseDxbc } from "./dxbc.js";
import { dxbcMetadataSchema } from "./formatMetadata/dxbcMetadata.js";

it("preserves the 512-byte ten-part container and reflects only declared fields", () => {
  const bytes = dxbcFixture();
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "1988a38661a25b7d774efc0fc1b1a964ecd1974f33ae4a0162db4a373f9bd564",
  );
  const parsed = parseDxbc(bytes);
  expect(parsed.limitations).toEqual([]);
  const metadata = dxbcMetadataSchema.parse(parsed.metadata);
  expect(metadata).toMatchObject({
    kind: "dxbc",
    version: 1,
    total_size: 512,
    part_count: 10,
    digest_md5: "0".repeat(32),
  });
  expect(
    metadata.parts.map(({ fourcc, offset, size }) => [fourcc, offset, size]),
  ).toEqual([
    ["SFI0", 80, 8],
    ["ISG1", 96, 8],
    ["OSG1", 112, 8],
    ["PSV0", 128, 28],
    ["RTS0", 164, 24],
    ["HASH", 196, 20],
    ["ILDN", 224, 12],
    ["DXIL", 244, 60],
    ["PRIV", 312, 64],
    ["XVND", 384, 128],
  ]);
  expect(
    metadata.parts.slice(0, 8).every((p) => p.known_name !== "unknown"),
  ).toBe(true);
  expect(metadata.parts.slice(8).map((p) => p.known_name)).toEqual([
    "unknown",
    "unknown",
  ]);
  expect(metadata.parts[4]?.rts0).toEqual({ version: 2 });
  expect(metadata.parts[6]?.ildn).toEqual({
    flags: 0,
    name_length: 8,
    debug_name: "a.pdb",
  });
  expect(metadata.parts[7]?.dxil).toEqual({
    program_version: {
      raw: 0x66,
      shader_kind_id: 0,
      shader_kind: "pixel",
      major: 6,
      minor: 6,
      model: "ps_6_6",
    },
    size_in_uint32: 15,
    dxil_magic: "DXIL",
    dxil_version: 0x106,
    bitcode_offset: 16,
    bitcode_size: 36,
    has_llvm_bitcode_magic: true,
  });
});

it("uses the bitcode header as the offset origin and preserves unknown shader kinds", () => {
  const bytes = dxbcFixture();
  bytes[4] = 0xfe;
  bytes.writeUInt32LE(0x77770065, 244);
  bytes.writeUInt32LE(20, 260);
  bytes.writeUInt32LE(32, 264);
  const { metadata } = parseDxbc(bytes);
  expect(metadata.digest_md5).toBe("fe" + "00".repeat(15));
  expect(metadata.parts[7]?.dxil).toMatchObject({
    program_version: {
      shader_kind_id: 0x7777,
      shader_kind: "unknown",
      model: null,
    },
    has_llvm_bitcode_magic: false,
  });
});

it.each([
  [0, 0, "unrecognized"],
  [20, 2, "unsupported"],
  [28, 0xffffffff, "malformed"],
  [36, 72, "malformed"],
] as const)("rejects invalid DXBC field at %i", (offset, value, kind) => {
  const bytes = dxbcFixture();
  bytes.writeUInt32LE(value, offset);
  expect(() => parseDxbc(bytes)).toThrowError(
    expect.objectContaining({
      failure: expect.objectContaining({
        format: "dxbc",
        kind,
        offset: expect.any(Number),
      }),
    }),
  );
});
it("reports truncated directory extents and preserves parts before a short tail", () => {
  const bytes = dxbcFixture();
  expect(() => parseDxbc(bytes.subarray(0, 70))).toThrowError(
    expect.objectContaining({
      failure: expect.objectContaining({
        kind: "truncated",
        field: "part_offsets",
        extent: { availableBytes: 38, requiredBytes: 40 },
      }),
    }),
  );
  const { metadata, limitations } = parseDxbc(bytes.subarray(0, 511));
  expect(metadata.parts).toHaveLength(9);
  expect(metadata.parts.at(-1)?.fourcc).toBe("PRIV");
  expect(limitations).toContainEqual(expect.stringContaining("truncated"));
});
it("rejects an excessive directory before allocating entries", () => {
  const bytes = Buffer.alloc(32 + 4097 * 12);
  dxbcFixture().copy(bytes, 0, 0, 32);
  bytes.writeUInt32LE(bytes.length, 24);
  bytes.writeUInt32LE(4097, 28);
  expect(() => parseDxbc(bytes)).toThrowError(
    expect.objectContaining({ kind: "limit" }),
  );
});
it("retains usable ranges when a part overlaps or reflected fields are invalid", () => {
  const bytes = dxbcFixture();
  bytes.writeUInt32LE(9, 76);
  bytes[228] = 0xff;
  bytes.writeUInt32LE(37, 264);
  const { metadata, limitations } = parseDxbc(bytes);
  expect(limitations).toHaveLength(3);
  expect(metadata.parts[0]?.index).toBe(1);
  expect(metadata.parts.map((p) => p.fourcc)).toEqual([
    "ISG1",
    "OSG1",
    "PSV0",
    "RTS0",
    "HASH",
    "ILDN",
    "DXIL",
    "PRIV",
    "XVND",
  ]);
  expect(metadata.parts.find((p) => p.fourcc === "ILDN")?.ildn).toBeUndefined();
  expect(metadata.parts.find((p) => p.fourcc === "DXIL")?.dxil).toBeUndefined();
});
