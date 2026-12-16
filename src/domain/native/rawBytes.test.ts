import { expect, it } from "vitest";
import { decodeBytePattern } from "./bytePattern.js";
import {
  hexDumpCodeUnits,
  formatHexDump,
  inspectRawBytesInputSchema,
  searchRawBytesInputSchema,
} from "./rawBytes.js";

const peHeaderBytes = Uint8Array.from([
  0x50, 0x45, 0x00, 0x00, 0x64, 0x86, 0x06, 0x00, 0x6c, 0x7d, 0xe9, 0x6a, 0x00,
  0x00, 0x00, 0x00,
]);

it("renders the xxd line with an absolute offset, grouped hex and printable ASCII", () => {
  expect(formatHexDump(peHeaderBytes, 0x78)).toBe(
    "00000078: 5045 0000 6486 0600 6c7d e96a 0000 0000  PE..d...l}.j....",
  );
});

it("pads a short last line so the ASCII column stays aligned and advances the offset by 16", () => {
  const bytes = Uint8Array.from([
    ...peHeaderBytes,
    0x41,
    0x42,
    0x43,
    0x7f,
    0x20,
  ]);
  expect(formatHexDump(bytes, 0x78).split("\n")).toEqual([
    "00000078: 5045 0000 6486 0600 6c7d e96a 0000 0000  PE..d...l}.j....",
    `00000088: 4142 437f 20${" ".repeat(29)}ABC. `,
  ]);
});

it("replaces non-printable bytes with a dot and keeps wide offsets exact", () => {
  expect(
    formatHexDump(Uint8Array.from([0x00, 0x1f, 0x7e, 0x80]), 0x1_0000_0000),
  ).toBe(`100000000: 001f 7e80${" ".repeat(32)}..~.`);
});

it("renders nothing for no bytes", () => {
  expect(formatHexDump(new Uint8Array(), 0)).toBe("");
});

it("accepts exact positive read lengths separately from the work budget", () => {
  for (const length of [4096, 4097, Number.MAX_SAFE_INTEGER])
    expect(
      inspectRawBytesInputSchema.safeParse({ path: "/f", length }).success,
    ).toBe(true);
  for (const length of [0, -1, 1.5])
    expect(
      inspectRawBytesInputSchema.safeParse({ path: "/f", length }).success,
    ).toBe(false);
  expect(
    inspectRawBytesInputSchema.safeParse({ path: "/f", length: 4, extra: true })
      .success,
  ).toBe(false);
});

it("reuses the canonical byte-pattern grammar and rejects unconstrained patterns", () => {
  const search = (extra: Record<string, unknown>) =>
    searchRawBytesInputSchema.safeParse({ path: "/f", ...extra });
  expect(search({ pattern: "50 45 00 00" }).success).toBe(true);
  expect(search({ pattern: "52494646 ???????? 57415645" }).success).toBe(true);
  expect(search({ pattern: "?? ?? ??" }).success).toBe(false);
  expect(search({ pattern: "50 45", mask: "00 00" }).success).toBe(false);
  expect(search({ pattern: "50 45", mask: "ff" }).success).toBe(false);
  expect(search({ pattern: "5" }).success).toBe(false);
  expect(search({ pattern: "50 45", max_matches: 1001 }).success).toBe(false);
  expect(search({ pattern: "50 45", max_matches: 0 }).success).toBe(false);
  expect(search({ pattern: "50 45", context_lines: 9 }).success).toBe(false);
  expect(search({ pattern: "50".repeat(257) }).success).toBe(true);
  expect(search({ pattern: "50".repeat(256) }).success).toBe(true);
});

it("decodes wildcards and masks into value and mask bytes", () => {
  expect(decodeBytePattern({ pattern: "52 ?? 46 ab" })).toEqual({
    value: Uint8Array.from([0x52, 0x00, 0x46, 0xab]),
    mask: Uint8Array.from([0xff, 0x00, 0xff, 0xff]),
  });
  expect(decodeBytePattern({ pattern: "ff 12 ??", mask: "f0 00 ff" })).toEqual({
    value: Uint8Array.from([0xf0, 0x00, 0x00]),
    mask: Uint8Array.from([0xf0, 0x00, 0x00]),
  });
});

it("accepts long valid pattern text and rejects malformed trailing whitespace", () => {
  const pattern = Array<string>(1000).fill("ff").join(" ");
  expect(
    searchRawBytesInputSchema.safeParse({ path: "/f", pattern, mask: pattern })
      .success,
  ).toBe(true);
  expect(
    searchRawBytesInputSchema.safeParse({
      path: "/f",
      pattern: "ff" + " ".repeat(2047),
    }).success,
  ).toBe(false);
});
it("predicts exact dump sizes across line and offset boundaries", () => {
  for (const length of [0, 1, 15, 16, 17, 49])
    for (const offset of [0, 0xfffffff8, 0xffffffff, 0x100000000])
      expect(hexDumpCodeUnits(length, offset)).toBe(
        BigInt(formatHexDump(new Uint8Array(length), offset).length),
      );
});

it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
  "rejects %s as a file offset for both operations",
  (offset) => {
    const path = "/f";
    expect(
      inspectRawBytesInputSchema.safeParse({ path, offset, length: 1 }).success,
    ).toBe(false);
    expect(
      searchRawBytesInputSchema.safeParse({
        path,
        pattern: "aa",
        start_offset: offset,
      }).success,
    ).toBe(false);
  },
);

it("accepts the largest safe offset without coercing or rounding it", () => {
  const path = "/f";
  const offset = Number.MAX_SAFE_INTEGER;
  expect(
    inspectRawBytesInputSchema.parse({ path, offset, length: 1 }).offset,
  ).toBe(offset);
  expect(
    searchRawBytesInputSchema.parse({
      path,
      pattern: "aa",
      start_offset: offset,
    }).start_offset,
  ).toBe(offset);
});
