import { describe, expect, it } from "vitest";

import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import { formatBinaryGuid } from "./binaryGuid.js";

describe("binaryGuid", () => {
  const sampleBytes = Uint8Array.from([
    0x78, 0x56, 0x34, 0x12, 0xbc, 0x9a, 0xf0, 0xde, 0x01, 0x23, 0x45, 0x67,
    0x89, 0xab, 0xcd, 0xef,
  ]);

  it("formats little-endian numeric fields while keeping clockSeq and node in source order", () => {
    const reader = BinaryReader.fromView(sampleBytes, true, "test");
    expect(formatBinaryGuid(reader, 0)).toBe(
      "12345678-9abc-def0-0123-456789abcdef",
    );
  });

  it("formats big-endian numeric fields in source byte order", () => {
    const reader = BinaryReader.fromView(sampleBytes, false, "test");
    expect(formatBinaryGuid(reader, 0)).toBe(
      "78563412-bc9a-f0de-0123-456789abcdef",
    );
  });

  it("zero-pads leading zero fields and respects a non-zero offset", () => {
    const padded = Uint8Array.from([
      0xff, 0xff, 0xff, 0xff, 0x0a, 0x00, 0x00, 0x00, 0x0b, 0x00, 0x0c, 0x00,
      0x00, 0x0d, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0xee,
    ]);
    const reader = BinaryReader.fromView(padded, true, "test");
    expect(formatBinaryGuid(reader, 4)).toBe(
      "0000000a-000b-000c-000d-000102030405",
    );
  });

  it.each([0, 4])(
    "rejects a truncated GUID at offset %i with structured location facts",
    (offset) => {
      const truncated = BinaryReader.fromView(
        Buffer.concat([Buffer.alloc(offset), sampleBytes.subarray(0, 15)]),
        true,
        "test",
      );
      try {
        formatBinaryGuid(truncated, offset);
        throw new Error("Expected a truncated GUID failure");
      } catch (error) {
        expect(error).toBeInstanceOf(BinaryFormatFailure);
        expect(error).toMatchObject({
          failure: { kind: "truncated", format: "test", field: "GUID", offset },
        });
      }
    },
  );
});
