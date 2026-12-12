import { expect, it } from "vitest";

import { suggestCommand } from "../../../src/cli/commandSuggestion.js";

it("prefers a case-insensitive prefix over a substring or a nearby typo", () => {
  expect(suggestCommand("SeT", ["seat", "asset", "setup"])).toBe("setup");
});

it("suggests an ordinary typo among candidates outside the distance limit", () => {
  expect(suggestCommand("setpu", ["environment-install", "setup", "xyz"])).toBe(
    "setup",
  );
  expect(suggestCommand("se", ["asset", "mcp", "version"])).toBe("asset");
  expect(suggestCommand("xy", ["setup", "sea", "version"])).toBeUndefined();
});

it("keeps the first candidate when multiple edit distances tie", () => {
  expect(suggestCommand("cAt", ["Cart", "CART", "cut"])).toBe("Cart");
});

it("scores candidate lengths after Unicode lowercasing", () => {
  expect(suggestCommand("İ", ["prefix-i\u0307", "i\u0307b", "İa"])).toBe(
    "i\u0307b",
  );
});
