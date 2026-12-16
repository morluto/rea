import { expect, it } from "vitest";

import { hex32Literal } from "./hex32Literal.js";

it("reads a 32-bit field as unsigned, unlike the signed literal helper", () => {
  expect(hex32Literal(0)).toBe("0x0");
  expect(hex32Literal(0xffff_ffff)).toBe("0xffffffff");
  // A header field with the high bit set keeps its magnitude rather than printing a
  // minus sign, which is why this helper exists beside hexLiteral.
  expect(hex32Literal(-1)).toBe("0xffffffff");
});
