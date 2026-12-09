import { describe, expect, it } from "vitest";

import { BinaryFormatFailure, BinaryReader } from "./binaryContainer.js";
import { BINARY_GUID_BYTES, formatBinaryGuid } from "./binaryGuid.js";

describe("binaryGuid", () => {
  const sampleBytes = Uint8Array.from([
    0x78,
    0x56,
    0x34,
    0x12, // data1
    0xbc,
    0x9a, // data2
    0xf0,
    0xde, // data3
    0x01,
    0x23, // clockSeq
    0x45,
    0x67,
    0x89,
    0xab,
    0xcd,
    0xef, // node
  ]);

  it("exports the 16-byte GUID size constant", () => {
    expect(BINARY_GUID_BYTES).toBe(16);
  });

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
      0xff,
      0xff,
      0xff,
      0xff, // preceding bytes
      0x0a,
      0x00,
      0x00,
      0x00, // data1 = 0x0000000a
      0x0b,
      0x00, // data2 = 0x000b
      0x0c,
      0x00, // data3 = 0x000c
      0x00,
      0x0d, // clockSeq
      0x00,
      0x01,
      0x02,
      0x03,
      0x04,
      0x05, // node
      0xee, // trailing byte
    ]);
    const reader = BinaryReader.fromView(padded, true, "test");
    expect(formatBinaryGuid(reader, 4)).toBe(
      "0000000a-000b-000c-000d-000102030405",
    );
  });

  it("throws BinaryFormatFailure when fewer than 16 bytes remain from offset", () => {
    const truncated = BinaryReader.fromView(
      sampleBytes.subarray(0, 15),
      true,
      "test",
    );
    expect(() => formatBinaryGuid(truncated, 0)).toThrow(BinaryFormatFailure);
  });
});
