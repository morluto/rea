import { expect, it } from "vitest";
import { spirvFixture, spirvInstruction } from "./spirv.fixture.js";
import { parseSpirv } from "./spirv.js";
import { spirvMetadataSchema } from "./formatMetadata/spirvMetadata.js";

it.each(["big", "little"] as const)(
  "reflects %s-endian words without consuming interface IDs or mutating the source",
  (endianness) => {
    const bytes = spirvFixture(endianness);
    const parsed = parseSpirv(bytes);
    expect(bytes.equals(spirvFixture(endianness))).toBe(true);
    expect(parsed.limitations).toEqual([]);
    expect(parsed.examinedWords).toBe((bytes.length - 20) / 4);
    expect(spirvMetadataSchema.parse(parsed.metadata)).toEqual({
      kind: "spirv",
      endianness,
      version: { major: 1, minor: 5, formatted: "1.5" },
      generator_magic: 0x8000b,
      generator_tool_id: 8,
      generator_version: 11,
      bound: 12980,
      schema: 0,
      capabilities: [
        { id: 1, name: "Shader" },
        { id: 0xf000, name: "unknown" },
      ],
      extensions: ["SPV_KHR_storage_buffer_storage_class"],
      entry_points: [
        {
          execution_model: { id: 4, name: "Fragment" },
          entry_point_id: 7,
          name: "main",
        },
        {
          execution_model: { id: 0xf001, name: "unknown" },
          entry_point_id: 9,
          name: "entry-\u03bb",
        },
      ],
    });
  },
);
it.each([
  [0, 1, "unrecognized"],
  [4, 0x10501, "malformed"],
  [4, 0x20000, "unsupported"],
  [12, 0, "malformed"],
  [16, 1, "unsupported"],
] as const)(
  "rejects invalid SPIR-V header field at %i",
  (offset, value, kind) => {
    const bytes = spirvFixture();
    bytes.writeUInt32LE(value, offset);
    expect(() => parseSpirv(bytes)).toThrowError(
      expect.objectContaining({
        failure: expect.objectContaining({ format: "spirv", offset, kind }),
      }),
    );
  },
);
it("reports header truncation with available and required bytes", () => {
  expect(() => parseSpirv(spirvFixture().subarray(0, 19))).toThrowError(
    expect.objectContaining({
      failure: expect.objectContaining({
        kind: "truncated",
        extent: { availableBytes: 19, requiredBytes: 20 },
      }),
    }),
  );
});
it.each([
  ["malformed", Buffer.alloc(4)],
  ["malformed", spirvInstruction(17, [])],
  ["malformed", spirvInstruction(15, [0, 12980], "main")],
  ["malformed", spirvInstruction(10, [0x41414141])],
  ["malformed", spirvInstruction(10, [0xff])],
  ["malformed", spirvInstruction(15, [0, 3, 0x80])],
  ["truncated", Buffer.of(0, 0)],
  ["truncated", Buffer.of(15, 0, 6, 0)],
] as const)(
  "stops at a %s instruction with earlier reflection intact",
  (kind, tail) => {
    const parsed = parseSpirv(
      spirvFixture("little", [spirvInstruction(17, [6]), tail]),
    );
    expect(parsed.metadata.capabilities).toEqual([{ id: 6, name: "Kernel" }]);
    expect(parsed.examinedWords).toBe(2);
    expect(parsed.limitations).toEqual([expect.stringContaining(kind)]);
  },
);
it("bounds reflected declarations and aggregate UTF-8 independently", () => {
  for (const instructions of [
    Array<Buffer>(4097).fill(spirvInstruction(17, [1])),
    Array<Buffer>(5).fill(spirvInstruction(10, [], "a".repeat(240000))),
  ]) {
    expect(() => parseSpirv(spirvFixture("little", instructions))).toThrowError(
      expect.objectContaining({ kind: "limit" }),
    );
  }
});
