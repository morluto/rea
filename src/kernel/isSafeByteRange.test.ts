import { expect, it } from "vitest";
import { isSafeByteRange } from "./isSafeByteRange.js";

it("admits empty ranges and checks the coordinates independently", () => {
  expect(isSafeByteRange(0, 0)).toBe(true);
  expect(
    isSafeByteRange(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  ).toBe(true);
});

it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
  "rejects %s as either byte coordinate",
  (value) => {
    expect(isSafeByteRange(value, 0)).toBe(false);
    expect(isSafeByteRange(0, value)).toBe(false);
  },
);
