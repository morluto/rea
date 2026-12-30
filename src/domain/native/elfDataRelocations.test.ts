import { expect, it } from "vitest";
import { elfAbsoluteDataRelocationWidths } from "./elfDataRelocations.js";
import { elfSectionRelocationExtent } from "./elfPointerRelocations.js";

it.each([
  [3, 32],
  [40, 32],
  [62, 64],
  [183, 64],
  [243, 32],
  [243, 64],
] as const)(
  "agrees with the image relocation widths for machine %i at %i bits",
  (machine, bits) => {
    const widths = elfAbsoluteDataRelocationWidths(machine, bits);
    expect(widths?.size).toBeGreaterThan(0);
    const extent = elfSectionRelocationExtent(machine, bits);
    for (const [type, width] of widths ?? [])
      expect(extent({ type })).toBe(width);
  },
);

it("maps LoongArch absolute data relocation widths for 32-bit and 64-bit objects", () => {
  expect(elfAbsoluteDataRelocationWidths(258, 32)).toEqual(new Map([[1, 4]]));
  expect(elfAbsoluteDataRelocationWidths(258, 64)).toEqual(
    new Map([
      [1, 4],
      [2, 8],
    ]),
  );
});

it("does not decode MIPS64 compound relocations or unknown machines", () => {
  expect(elfAbsoluteDataRelocationWidths(8, 64)).toBeUndefined();
  expect(elfAbsoluteDataRelocationWidths(0xfeed, 64)).toBeUndefined();
});
