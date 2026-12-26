import { describe, expect, it } from "vitest";
import {
  parseSvdInteger,
  readSvdInteger,
  svdDimNames,
} from "./firmwareSvdXml.js";

describe("readSvdInteger", () => {
  it.each([
    ["0x10", 16, "10", 1n],
    ["0X10", 16, "10", 1n],
    ["+0x0010K", 16, "10", 1024n],
    ["#1010", 2, "1010", 1n],
    ["+#0101m", 2, "101", 1024n ** 2n],
    ["00042", 10, "42", 1n],
    ["+42g", 10, "42", 1024n ** 3n],
  ] as const)("reads %s", (text, radix, digits, multiplier) => {
    expect(readSvdInteger(text)).toEqual({ radix, digits, multiplier });
  });

  it.each([
    "",
    "+",
    "0x",
    "#",
    "0b1",
    "#102",
    "#2",
    "-4",
    "++4",
    "4q",
    "4kk",
    "0x1q",
    "12a",
    "1 2",
  ])("rejects %s", (text) => {
    expect(readSvdInteger(text)).toBeNull();
  });
});

describe("parseSvdInteger", () => {
  it.each([
    ["0x40020C00", 0xffff_ffffn, 0x4002_0c00n],
    ["#10100", 0xffff_ffffn, 20n],
    ["1k", 0xffff_ffffn, 1024n],
    ["1K", 0xffff_ffffn, 1024n],
    ["1m", 0xffff_ffffn, 1024n ** 2n],
    ["1M", 0xffff_ffffn, 1024n ** 2n],
    ["1g", 0xffff_ffffn, 1024n ** 3n],
    ["1G", 0xffff_ffffn, 1024n ** 3n],
    ["1t", 0xffff_ffff_ffff_ffffn, 1024n ** 4n],
    ["1T", 0xffff_ffff_ffff_ffffn, 1024n ** 4n],
    ["+0X10k", 0xffff_ffffn, 16n * 1024n],
    ["+#101K", 0xffff_ffffn, 5n * 1024n],
    ["+1073875968", 0xffff_ffffn, 1073875968n],
  ] as const)("parses %s within the maximum %s", (text, maximum, expected) => {
    expect(parseSvdInteger(text, maximum)).toBe(expected);
  });

  it.each([
    ["0x100000000", 0xffff_ffffn],
    ["4g", 0xffff_ffffn],
    [`#1${"0".repeat(32)}`, 0xffff_ffffn],
    ["18446744073709551616", 0xffff_ffff_ffff_ffffn],
    ["18014398509481984k", 0xffff_ffff_ffff_ffffn],
    [`#1${"0".repeat(64)}`, 0xffff_ffff_ffff_ffffn],
    [`1${"0".repeat(20)}`, 0xffff_ffff_ffff_ffffn],
    ["#102", 0xffff_ffffn],
    ["4q", 0xffff_ffffn],
  ] as const)("rejects %s within the maximum %s", (text, maximum) => {
    expect(parseSvdInteger(text, maximum)).toBeNull();
  });
});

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
