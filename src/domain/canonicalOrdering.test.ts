import { expect, it } from "vitest";
import {
  sortByStringKey,
  sortedPrefix,
  uniqueSorted,
  uniqueSortedBy,
} from "./canonicalOrdering.js";
import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";

it("keeps earlier ties and admits late winners after skipping a long tail", () => {
  const scores = [2, 1, 2, 4, 5, 6, ...Array<number>(64).fill(2), 0];
  const rows = scores.map((score, index) => ({ score, index }));
  const first = sortedPrefix(rows.values(), 3, (a, b) => a.score - b.score);
  expect(first.map(({ index }) => index)).toEqual([rows.length - 1, 1, 0]);
});

it("matches code-point order for BMP strings and falls back for surrogates", () => {
  const bmp = ["b", "a", "é", "\uE000", "A"];
  expect(uniqueSorted(bmp)).toEqual([...bmp].sort(compareUnicodeCodePoints));
  expect(
    sortByStringKey(
      bmp.map((key) => ({ key })),
      "key",
    ).map(({ key }) => key),
  ).toEqual([...bmp].sort(compareUnicodeCodePoints));
  expect(
    uniqueSortedBy(
      bmp.map((key) => ({ key, value: key })),
      ({ key }) => key,
    ).map(({ key }) => key),
  ).toEqual([...bmp].sort(compareUnicodeCodePoints));

  const surrogates = ["\u{10000}", "\uE000", "\ud800", "a"];
  expect(uniqueSorted(surrogates)).toEqual(
    [...surrogates].sort(compareUnicodeCodePoints),
  );
  expect(
    sortByStringKey(
      surrogates.map((key) => ({ key })),
      "key",
    ).map(({ key }) => key),
  ).toEqual([...surrogates].sort(compareUnicodeCodePoints));
  expect(
    uniqueSortedBy(
      surrogates.map((key) => ({ key, value: key })),
      ({ key }) => key,
    ).map(({ key }) => key),
  ).toEqual([...surrogates].sort(compareUnicodeCodePoints));
});
