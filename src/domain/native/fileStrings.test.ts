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
      Buffer.from([0xe2, 0x82]),
      ascii("right"),
      Buffer.from([0xc0, 0xaf]),
      ascii("more"),
      Buffer.from([0xed, 0xa0, 0x80]),
      ascii("tail"),
    ]);
    expect(strings(scan(bytes, { encodings: ["utf-8"] }))).toEqual([
      { offset: 0, byte_length: 4, encoding: "utf-8", value: "left" },
      { offset: 6, byte_length: 5, encoding: "utf-8", value: "right" },
      { offset: 13, byte_length: 4, encoding: "utf-8", value: "more" },
      { offset: 20, byte_length: 4, encoding: "utf-8", value: "tail" },
    ]);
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

  it("keeps preview and retry boundaries across long UTF-8 runs spanning chunks", () => {
    const first = `é\t${"A".repeat(320)}`;
    const second = "B".repeat(511);
    const bytes = Buffer.from(`\0${first}\0${second}`, "utf8");
    const fitting = Buffer.byteLength(first) + 2;
    const options = { encodings: ["utf-8"] as FileStringEncoding[], chunk: 47 };
    expect(scan(bytes, { ...options, maxStrings: 1 })).toEqual({
      overflow: { completeBefore: fitting },
    });
    expect(
      scan(bytes, { ...options, window: { offset: 0, length: fitting } }),
    ).toMatchObject({
      strings: [
        {
          offset: 1,
          byte_length: Buffer.byteLength(first),
          length: first.length,
          value: first.slice(0, MAX_FILE_STRING_VALUE_CHARACTERS),
          value_truncated: true,
        },
      ],
    });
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

  it("marks a string cut inside a character at either window edge", () => {
    const euro = Buffer.concat([ascii("abcd"), Buffer.from("€z", "utf8")]);
    expect(
      scan(euro, { encodings: ["utf-8"], window: { offset: 0, length: 6 } }),
    ).toEqual({
      strings: [
        {
          offset: 0,
          byte_length: 4,
          encoding: "utf-8",
          length: 4,
          value: "abcd",
          window_edge: "end",
        },
      ],
      counts: { "utf-8": 1, "utf-16le": 0, "utf-16be": 0 },
    });
    const lead = Buffer.concat([Buffer.from("x€", "utf8"), ascii("abcd")]);
    const started = scan(lead, {
      encodings: ["utf-8"],
      window: { offset: 2, length: lead.length - 2 },
    });
    if (!("strings" in started)) throw new Error("unexpected overflow");
    expect(started.strings).toEqual([
      expect.objectContaining({
        offset: 4,
        value: "abcd",
        window_edge: "start",
      }),
    ]);
    const wide = utf16le("abcdef");
    const cutEnd = scan(wide, {
      encodings: ["utf-16le"],
      minLength: 3,
      window: { offset: 0, length: 7 },
    });
    if (!("strings" in cutEnd)) throw new Error("unexpected overflow");
    expect(cutEnd.strings).toEqual([
      expect.objectContaining({ offset: 0, value: "abc", window_edge: "end" }),
    ]);
    const cutStart = scan(wide, {
      encodings: ["utf-16le"],
      minLength: 3,
      window: { offset: 1, length: 11 },
    });
    if (!("strings" in cutStart)) throw new Error("unexpected overflow");
    expect(cutStart.strings).toEqual([
      expect.objectContaining({
        offset: 2,
        value: "bcdef",
        window_edge: "start",
      }),
    ]);
    const whole = scan(euro, { encodings: ["utf-8"] });
    if (!("strings" in whole)) throw new Error("unexpected overflow");
    expect(whole.strings[0]).not.toHaveProperty("window_edge");
  });

  it.each(["utf-16le", "utf-16be"] as const)(
    "only flags split %s units that could extend the printable run",
    (encoding) => {
      for (const [text, edge] of [
        ["\u0101Name\u0101", undefined],
        ["\tName\u0101", "start"],
        ["\u0101Nameé", "end"],
        ["\tNameé", "both"],
      ] as const) {
        const bytes = utf16le(text);
        if (encoding === "utf-16be") bytes.swap16();
        const result = scan(bytes, {
          encodings: [encoding],
          window: { offset: 1, length: 10 },
          chunk: 1,
        });
        if (!("strings" in result)) throw new Error("unexpected overflow");
        expect(result.strings).toEqual([
          {
            offset: 2,
            byte_length: 8,
            encoding,
            length: 4,
            value: "Name",
            ...(edge === undefined ? {} : { window_edge: edge }),
          },
        ]);
      }
    },
  );

  it.each([1, 3, 8])(
    "keeps a positive prefix when an overlapping run starts at the window origin (chunk %s)",
    (chunk) => {
      const bytes = utf16le("aaaa");
      const options = {
        minLength: 1,
        encodings: ["utf-8", "utf-16le"] as FileStringEncoding[],
        maxStrings: 2,
        chunk,
      };
      const refused = scan(bytes, options);
      if (!("overflow" in refused)) throw new Error("expected overflow");
      expect(refused.overflow.completeBefore).toBe(2);
      const retry = scan(bytes, {
        ...options,
        window: { offset: 0, length: 2 },
      });
      expect(
        strings(retry).map(({ encoding, value }) => ({ encoding, value })),
      ).toEqual([
        { encoding: "utf-8", value: "a" },
        { encoding: "utf-16le", value: "a" },
      ]);
      if (!("strings" in retry)) throw new Error("expected a fitting prefix");
      expect(
        retry.strings.some(({ window_edge }) => window_edge === "end"),
      ).toBe(true);
      expect(
        strings(scan(bytes, { ...options, window: { offset: 2, length: 2 } })),
      ).toHaveLength(2);
    },
  );

  it("backs up through touching encodings without stalling at the window origin", () => {
    const bytes = ascii("\x01word\0\x01ABCD\0E\0F\0G\0H\0I\0J\0");
    const options = {
      encodings: ["utf-8", "utf-16le", "utf-16be"] as FileStringEncoding[],
      chunk: 1,
    };
    const inspect = (offset: number, maxStrings: number, end = bytes.length) =>
      scan(bytes, {
        ...options,
        maxStrings,
        window: { offset, length: end - offset },
      });
    expect(inspect(1, 3)).toEqual({ overflow: { completeBefore: 7 } });
    expect(strings(inspect(7, 3)).map((row) => row.value)).toEqual([
      "ABCD",
      "DEFGHIJ",
      "EFGHIJ",
    ]);
    const retry = inspect(7, 2);
    if (!("overflow" in retry)) throw new Error("expected overflow");
    expect(retry.overflow.completeBefore).toBeGreaterThan(7);
    expect(strings(inspect(7, 2, retry.overflow.completeBefore))).toHaveLength(
      2,
    );
  });

  it("names a fitting window that a mixed-encoding retry admits", () => {
    let seed = 7;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    const parts: Buffer[] = [];
    for (let index = 0; index < 400; index += 1) {
      const text = "word".repeat(1 + (next() % 3)).slice(0, 4 + (next() % 6));
      const kind = next() % 3;
      parts.push(
        kind === 0
          ? ascii(text)
          : kind === 1
            ? utf16le(text)
            : Buffer.from(text, "utf16le").swap16(),
        Buffer.from([0x01, 0x02, 0x01].slice(0, 1 + (next() % 3))),
      );
    }
    const bytes = Buffer.concat(parts);
    const encodings: FileStringEncoding[] = ["utf-8", "utf-16le", "utf-16be"];
    const maxStrings = 50;
    const fits = new Set<number>();
    for (const chunk of [1, 3, 64, bytes.length]) {
      const refused = scan(bytes, { encodings, maxStrings, chunk });
      if (!("overflow" in refused)) throw new Error("expected overflow");
      const fitting = refused.overflow.completeBefore;
      fits.add(fitting);
      const retried = scan(bytes, {
        encodings,
        maxStrings,
        chunk,
        window: { offset: 0, length: fitting },
      });
      expect(retried).toHaveProperty("strings");
    }
    expect(fits.size).toBe(1);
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
