import { expect, it } from "vitest";

import { utf8HeadExcerpt } from "./utf8HeadExcerpt.js";

const expectHead = (
  source: string,
  budget: number,
  expected: { text: string; bytes: number; truncated: boolean },
) => expect(utf8HeadExcerpt(source, budget)).toEqual(expected);

it("keeps text within the budget unchanged", () => {
  expectHead("abc", 3, { text: "abc", bytes: 3, truncated: false });
  expectHead("𐐷\uD800", 9, { text: "𐐷\uD800", bytes: 7, truncated: false });
  expectHead("", 0, { text: "", bytes: 0, truncated: false });
});

it("keeps the start and never splits a character", () => {
  // "é" is 2 bytes, "€" 3 and "😀" 4 (a surrogate pair).
  expectHead("aé€z", 5, { text: "aé", bytes: 3, truncated: true });
  expectHead("aé€z", 6, { text: "aé€", bytes: 6, truncated: true });
  expectHead("😀x", 3, { text: "", bytes: 0, truncated: true });
  expectHead("😀x", 4, { text: "😀", bytes: 4, truncated: true });
});

it("charges a lone surrogate as its 3-byte replacement and keeps the source unit", () => {
  expectHead("\uD800ab", 4, { text: "\uD800a", bytes: 4, truncated: true });
});

it("returns nothing for a non-positive budget", () => {
  expectHead("abc", 0, { text: "", bytes: 0, truncated: true });
  expectHead("abc", -1, { text: "", bytes: 0, truncated: true });
});
