import { expect, it } from "vitest";
import { sortedPrefix } from "./canonicalOrdering.js";

it("keeps earlier ties and admits late winners after skipping a long tail", () => {
  const scores = [2, 1, 2, 4, 5, 6, ...Array<number>(64).fill(2), 0];
  const rows = scores.map((score, index) => ({ score, index }));
  const first = sortedPrefix(rows.values(), 3, (a, b) => a.score - b.score);
  expect(first.map(({ index }) => index)).toEqual([rows.length - 1, 1, 0]);
});
