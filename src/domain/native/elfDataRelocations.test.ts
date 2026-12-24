import { expect, it } from "vitest";
import { elfAbsoluteDataRelocationWidths } from "./elfDataRelocations.js";
import { elfRelocationWidth } from "./elfPointerRelocations.js";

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
    for (const [type, width] of widths ?? [])
      expect(elfRelocationWidth(machine, type, bits)).toBe(width);
  },
);

it("does not decode MIPS64 compound relocations or unknown machines", () => {
  expect(elfAbsoluteDataRelocationWidths(8, 64)).toBeUndefined();
  expect(elfAbsoluteDataRelocationWidths(0xfeed, 64)).toBeUndefined();
});
