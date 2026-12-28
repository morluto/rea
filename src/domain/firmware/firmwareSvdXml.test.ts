import { describe, expect, it } from "vitest";
import {
  parseSvdUnsigned32,
  parseSvdUnsignedBigInt,
  svdDimNames,
} from "./firmwareSvdXml.js";

describe("svdDimNames", () => {
  it.each([
    ["UART[%s]", 3, null, ["UART[0]", "UART[1]", "UART[2]"]],
    ["CH%s_%s", 2, "A,BC", ["CHA_A", "CHBC_BC"]],
    ["GPIO", 2, "8-9", ["GPIO8", "GPIO9"]],
    ["P%s", 3, "x-z", ["Px", "Py", "Pz"]],
    ["R%s", 11, null, Array.from({ length: 11 }, (_, i) => `R${String(i)}`)],
  ] as const)(
    "names %s instances and reports each name's length without building it",
    (rawName, dim, dimIndex, expected) => {
      const names = svdDimNames(rawName, dim, dimIndex);
      const indexes = Array.from({ length: dim }, (_, i) => i);
      expect(indexes.map((i) => names.nameAt(i))).toEqual(expected);
      expect(indexes.map((i) => names.lengthAt(i))).toEqual(
        expected.map((name) => name.length),
      );
    },
  );
});

describe("parseSvdUnsignedBigInt and parseSvdUnsigned32", () => {
  it.each([
    ["0x40020C00", 0x4002_0c00n, 0x4002_0c00],
    ["0X40020C00", 0x4002_0c00n, 0x4002_0c00],
    ["+0x40020C00", 0x4002_0c00n, 0x4002_0c00],
    ["+0X40020C00", 0x4002_0c00n, 0x4002_0c00],
    [" +0004096 ", 4096n, 4096],
    ["0X0000000000000000000010", 0x10n, 0x10],
    ["0xffffffff", 0xffff_ffffn, 0xffff_ffff],
    ["0X100000000", 0x1_0000_0000n, null],
  ] as const)("parses %s", (raw, expectedBigInt, expectedU32) => {
    expect(parseSvdUnsignedBigInt(raw)).toBe(expectedBigInt);
    expect(parseSvdUnsigned32(raw)).toBe(expectedU32);
  });

  it.each(["", "+", "-1", "-0x1", "0x", "0X", "+0X", "0x1g", "++1"] as const)(
    "rejects malformed input %s",
    (raw) => {
      expect(parseSvdUnsignedBigInt(raw)).toBeNull();
      expect(parseSvdUnsigned32(raw)).toBeNull();
    },
  );
});
