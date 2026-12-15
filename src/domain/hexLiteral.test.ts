import { expect, it } from "vitest";

import { hexLiteral } from "./hexLiteral.js";

it("spells a bigint with the 0x prefix in lower-case digits", () => {
  expect(hexLiteral(0n)).toBe("0x0");
  expect(hexLiteral(0xdead_beefn)).toBe("0xdeadbeef");
});

it("spells a number the same way, without the unsigned read a 32-bit field needs", () => {
  expect(hexLiteral(4096)).toBe("0x1000");
  // A signed read keeps the minus sign; hex32Literal is the helper for fields whose
  // high bit means magnitude rather than sign.
  expect(hexLiteral(-1)).toBe("0x-1");
});
