import { expect, it } from "vitest";

import { hex32Literal } from "./hex32Literal.js";

it("reads a 32-bit field as unsigned, unlike the signed literal helper", () => {
  expect(hex32Literal(0)).toBe("0x0");
  expect(hex32Literal(0xffff_ffff)).toBe("0xffffffff");
  expect(hex32Literal(-1)).toBe("0xffffffff");
});
