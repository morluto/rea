import { describe, expect, it } from "vitest";
import {
  createFileStringScanner,
  inspectFileStringsInputSchema,
  MAX_FILE_STRING_VALUE_CHARACTERS,
  type FileStringEncoding,
} from "./fileStrings.js";

const scan = (
  bytes: Uint8Array,
  {
    encodings = ["utf-8", "utf-16le"] as FileStringEncoding[],
    minLength = 4,
    window = { offset: 0, length: bytes.length },
    chunk = bytes.length,
    maxStrings,
  }: {
    encodings?: FileStringEncoding[];
    minLength?: number;
    window?: { offset: number; length: number };
    chunk?: number;
    maxStrings?: number;
  } = {},
) => {
  const scanner = createFileStringScanner({
    minLength,
    encodings,
    window,
    fileBytes: bytes.length,
    ...(maxStrings === undefined ? {} : { maxStrings }),
  });
  const end = window.offset + window.length;
  for (let at = window.offset; at < end; at += Math.max(chunk, 1))
    scanner.push(bytes.subarray(at, Math.min(at + chunk, end)), at);
  return scanner.finish();
};

const strings = (result: ReturnType<typeof scan>) => {
  if (!("strings" in result)) throw new Error("unexpected overflow");
  return result.strings.map(({ offset, byte_length, encoding, value }) => ({
    offset,
    byte_length,
    encoding,
    value,
  }));
};

const utf16le = (text: string) => Buffer.from(text, "utf16le");
const ascii = (text: string) => Buffer.from(text, "latin1");

describe("createFileStringScanner", () => {
  it("reports ASCII, UTF-8 and UTF-16LE strings at their byte offsets", () => {
    const bytes = Buffer.concat([
      Buffer.from([0, 1, 2]),
      ascii("Hello"),
      Buffer.from([0xff]),
      Buffer.from("Grüße", "utf8"),
      Buffer.from([0, 0]),
      utf16le("Name"),
      Buffer.from([0x07, 0x00]),
    ]);
    expect(strings(scan(bytes))).toEqual([
      { offset: 3, byte_length: 5, encoding: "utf-8", value: "Hello" },
      { offset: 9, byte_length: 7, encoding: "utf-8", value: "Grüße" },
      { offset: 18, byte_length: 8, encoding: "utf-16le", value: "Name" },
    ]);
  });

  it("decodes the same strings whatever the read boundaries are", () => {
    const bytes = Buffer.concat([
      ascii("abc"),
      Buffer.from("€uro", "utf8"),
      Buffer.from([0x01, 0x01]),
      utf16le("wide text"),
      Buffer.from([0x01]),
      utf16le("odd"),
      Buffer.from([0, 0]),
    ]);
    const whole = strings(scan(bytes, { minLength: 3 }));
    expect(whole.map((entry) => entry.value)).toContain("abc€uro");
    expect(whole.map((entry) => entry.value)).toContain("wide text");
    for (const chunk of [1, 2, 3, 5, 7])
      expect(strings(scan(bytes, { minLength: 3, chunk }))).toEqual(whole);
  });

  it("ends a string at an ill-formed sequence instead of replacing it", () => {
    const bytes = Buffer.concat([
      ascii("left"),
      Buffer.from([0xe2, 0x82]), // truncated three-byte sequence
      ascii("right"),
      Buffer.from([0xc0, 0xaf]), // overlong "/"
      ascii("more"),
      Buffer.from([0xed, 0xa0, 0x80]), // UTF-8 encoded surrogate
      ascii("tail"),
    ]);
    expect(strings(scan(bytes, { encodings: ["utf-8"] }))).toEqual([
      { offset: 0, byte_length: 4, encoding: "utf-8", value: "left" },
      { offset: 6, byte_length: 5, encoding: "utf-8", value: "right" },
      { offset: 13, byte_length: 4, encoding: "utf-8", value: "more" },
      { offset: 20, byte_length: 4, encoding: "utf-8", value: "tail" },
    ]);
    // A lone surrogate code unit ends a UTF-16 string.
    const wide = Buffer.concat([
      utf16le("abcd"),
      Buffer.from([0x00, 0xd8]),
      utf16le("efgh"),
    ]);
    expect(strings(scan(wide, { encodings: ["utf-16le"] }))).toEqual([
      { offset: 0, byte_length: 8, encoding: "utf-16le", value: "abcd" },
      { offset: 10, byte_length: 8, encoding: "utf-16le", value: "efgh" },
    ]);
  });

  it("finds UTF-16 strings at odd offsets and in big-endian order", () => {
    const bytes = Buffer.concat([
      Buffer.from([0x09]),
      utf16le("Odd!"),
      Buffer.from([0x01, 0x01]),
      Buffer.from("Big!", "utf16le").swap16(),
    ]);
    expect(
      strings(scan(bytes, { encodings: ["utf-16le", "utf-16be"] })),
    ).toEqual([
      { offset: 1, byte_length: 8, encoding: "utf-16le", value: "Odd!" },
      { offset: 11, byte_length: 8, encoding: "utf-16be", value: "Big!" },
    ]);
  });

  it("keeps the minimum length and reports long values truncated", () => {
    const long = "x".repeat(MAX_FILE_STRING_VALUE_CHARACTERS + 10);
    const bytes = Buffer.concat([ascii("abc"), Buffer.from([0]), ascii(long)]);
    const result = scan(bytes, { encodings: ["utf-8"] });
    if (!("strings" in result)) throw new Error("unexpected overflow");
    expect(result.strings).toEqual([
      {
        offset: 4,
        byte_length: long.length,
        encoding: "utf-8",
        length: long.length,
        value: "x".repeat(MAX_FILE_STRING_VALUE_CHARACTERS),
        value_truncated: true,
      },
    ]);
  });

  it("marks strings cut by a window edge that is not a file edge", () => {
    const bytes = ascii("0123456789");
    const result = scan(bytes, {
      encodings: ["utf-8"],
      window: { offset: 2, length: 5 },
    });
    if (!("strings" in result)) throw new Error("unexpected overflow");
    expect(result.strings).toEqual([
      {
        offset: 2,
        byte_length: 5,
        encoding: "utf-8",
        length: 5,
        value: "23456",
        window_edge: "both",
      },
    ]);
    const whole = scan(bytes, { encodings: ["utf-8"] });
    if (!("strings" in whole)) throw new Error("unexpected overflow");
    expect(whole.strings[0]).not.toHaveProperty("window_edge");
  });

  it("stops at the string cap and names a window that fits", () => {
    const bytes = ascii("aaaa\0bbbb\0cccc\0dddd");
    const result = scan(bytes, { encodings: ["utf-8"], maxStrings: 2 });
    expect(result).toEqual({ overflow: { completeBefore: 10 } });
    expect(
      strings(
        scan(bytes, {
          encodings: ["utf-8"],
          maxStrings: 2,
          window: { offset: 0, length: 10 },
        }),
      ).map((entry) => entry.value),
    ).toEqual(["aaaa", "bbbb"]);
  });
});

describe("inspectFileStringsInputSchema", () => {
  it("applies defaults and refuses repeated encodings", () => {
    expect(inspectFileStringsInputSchema.parse({ path: "/tmp/x" })).toEqual({
      path: "/tmp/x",
      min_length: 4,
      encodings: ["utf-8", "utf-16le"],
      offset: 0,
    });
    expect(
      inspectFileStringsInputSchema.safeParse({
        path: "/tmp/x",
        encodings: ["utf-8", "utf-8"],
      }).success,
    ).toBe(false);
  });
});
