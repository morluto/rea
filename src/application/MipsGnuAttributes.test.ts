import {
  u32,
  vendorAttributeSection,
} from "../../tests/fixtures/elfVendorAttributes.js";
import { describe, expect, it } from "vitest";
import { parseMipsGnuAttributes } from "./MipsGnuAttributes.js";

const section = vendorAttributeSection("gnu");

describe("MIPS GNU attribute parsing", () => {
  it.each([true, false])(
    "reads MIPS FP and MSA ABI attributes in ELF byte order (little=%s)",
    (little) => {
      expect(
        parseMipsGnuAttributes(section([4, 1, 8, 0], { little }), little),
      ).toEqual({ ok: true, value: { fpAbi: 1, msa: 0 } });
    },
  );

  it("retains a multi-byte value and a missing tag separately", () => {
    expect(parseMipsGnuAttributes(section([4, 0x85, 0x01]), true)).toEqual({
      ok: true,
      value: { fpAbi: 133, msa: null },
    });
    expect(parseMipsGnuAttributes(section([]), true)).toEqual({
      ok: true,
      value: { fpAbi: null, msa: null },
    });
  });

  it.each([
    ["unknown version", Buffer.from([0x42]), /format version/u],
    [
      "unterminated vendor",
      Buffer.from([0x41, ...u32(7, true), 0x67, 0x6e, 0x75]),
      /unterminated/u,
    ],
    ["non-GNU vendor", section([4, 1], { vendor: "arm" }), /non-GNU vendor/u],
    ["section scope", section([4, 1], { scope: 2 }), /sections or symbols/u],
    ["symbol scope", section([4, 1], { scope: 3 }), /sections or symbols/u],
    ["unknown tag", section([6, 1]), /tag 6/u],
    [
      "duplicate FP tag",
      section([4, 1, 4, 1]),
      /duplicate MIPS GNU floating-point/u,
    ],
    ["duplicate MSA tag", section([8, 0, 8, 0]), /duplicate MIPS GNU MSA/u],
    [
      "truncated value",
      section([4, 0x81]),
      /malformed MIPS GNU attribute value/u,
    ],
    [
      "value wider than 32 bits",
      section([4, 0xff, 0xff, 0xff, 0xff, 0x1f]),
      /malformed MIPS GNU attribute value/u,
    ],
  ] as const)("refuses %s", (_label, bytes, reason) => {
    const result = parseMipsGnuAttributes(bytes, true);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(reason);
  });

  it("reports the byte extent of a truncated subsection length", () => {
    expect(parseMipsGnuAttributes(Buffer.from([0x41, 1, 0]), true)).toEqual({
      ok: false,
      error:
        "truncated MIPS GNU attribute subsection length at byte offset 1: 2 byte(s) available, 4 required",
    });
  });

  it("reports the byte extent of a truncated scope length", () => {
    const bytes = Buffer.from([
      0x41,
      ...u32(10, true),
      0x67,
      0x6e,
      0x75,
      0,
      1,
      0,
    ]);
    expect(parseMipsGnuAttributes(bytes, true)).toEqual({
      ok: false,
      error:
        "truncated MIPS GNU attribute scope length at byte offset 10: 1 byte(s) available, 4 required",
    });
  });

  it("reports how many bytes remain when a subsection length overruns the section", () => {
    const bytes = Buffer.from([0x41, ...u32(64, true), 0x67, 0x6e, 0x75, 0]);
    expect(parseMipsGnuAttributes(bytes, true)).toEqual({
      ok: false,
      error:
        "MIPS GNU attribute subsection length does not fit the section: the subsection at byte offset 1 declares 64 bytes but only 8 bytes remain",
    });
  });

  it("reports the minimum size when a subsection declares a shorter length", () => {
    const bytes = Buffer.from([0x41, ...u32(3, true)]);
    expect(parseMipsGnuAttributes(bytes, true)).toEqual({
      ok: false,
      error:
        "MIPS GNU attribute subsection length at byte offset 1 declares 3 bytes, below the 4-byte minimum",
    });
  });

  it("reports the minimum size when a scope declares a shorter length", () => {
    const bytes = Buffer.from([
      0x41,
      ...u32(14, true),
      0x67,
      0x6e,
      0x75,
      0,
      0x81,
      0,
      ...u32(5, true),
    ]);
    expect(parseMipsGnuAttributes(bytes, true)).toEqual({
      ok: false,
      error:
        "MIPS GNU attribute scope length at byte offset 9 declares 5 bytes, below the 6-byte minimum",
    });
  });

  it("requires subsection lengths in the ELF byte order", () => {
    expect(
      parseMipsGnuAttributes(section([4, 1], { little: true }), false).ok,
    ).toBe(false);
  });

  it("reports how many bytes remain when a scope overruns its vendor subsection", () => {
    const bytes = section([4, 1]);
    bytes.writeUInt32LE(64, 1 + 4 + 4 + 1);
    expect(parseMipsGnuAttributes(bytes, true)).toEqual({
      ok: false,
      error:
        "MIPS GNU attribute scope length does not fit its subsection: the scope at byte offset 9 declares 64 bytes but only 7 bytes remain",
    });
  });

  it("refuses a repeated GNU vendor subsection", () => {
    const one = section([4, 1]);
    const result = parseMipsGnuAttributes(
      Buffer.concat([one, one.subarray(1)]),
      true,
    );
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error).toMatch(/duplicate MIPS GNU attribute vendor/u);
  });
});
