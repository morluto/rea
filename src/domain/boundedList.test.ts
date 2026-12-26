import { expect, it } from "vitest";

import {
  BoundedListCollector,
  boundedList,
  byteBoundedList,
  byteBoundedMappedList,
  describeBoundedList,
} from "./boundedList.js";

it("retains up to the maximum and counts every item past it", () => {
  expect(boundedList([1, 2], 3)).toEqual({ items: [1, 2], omitted: 0 });
  expect(boundedList([1, 2, 3, 4, 5], 3)).toEqual({
    items: [1, 2, 3],
    omitted: 2,
  });
  expect(boundedList([0, 1, 2, 3], 3, 2)).toEqual({
    items: [0, 1, 2],
    omitted: 3,
  });
});

it("collects up to the maximum and counts later pushes", () => {
  const collector = new BoundedListCollector<string>(2);
  for (const item of ["a", "b", "c", "d"]) collector.push(item);
  expect(collector.retains("a")).toBe(true);
  expect(collector.retains("c")).toBe(false);
  expect(collector.toList()).toEqual({ items: ["a", "b"], omitted: 2 });
});

it("names the retained items and counts the rest", () => {
  expect(describeBoundedList(boundedList(["a", "b"], 3), "; ")).toBe("a; b");
  expect(describeBoundedList(boundedList(["a", "b", "c", "d"], 2), ", ")).toBe(
    "a, b, and 2 more",
  );
  expect(describeBoundedList(boundedList(["a", "b"], 0), ", ")).toBe(
    "and 2 more",
  );
});

it("keeps the leading items whose compact JSON array fits the bytes", () => {
  const bytes = (items: readonly unknown[]) =>
    Buffer.byteLength(JSON.stringify(items));
  const items = ["a", 'quote"d', "é✓", { name: "x\n" }, "tail"];
  for (let maximum = 0; maximum <= bytes(items) + 1; maximum += 1) {
    let fits = 0;
    while (fits < items.length && bytes(items.slice(0, fits + 1)) <= maximum)
      fits += 1;
    expect(byteBoundedList(items, maximum)).toEqual({
      items: items.slice(0, fits),
      omitted: items.length - fits,
    });
  }
  expect(byteBoundedList(["x".repeat(20), "y"], 10)).toEqual({
    items: [],
    omitted: 2,
  });
});

it("projects only the retained prefix and the first non-fitting candidate", () => {
  for (const maximum of [0, 6, 11, 16, 21]) {
    const visited: number[] = [];
    const expected = byteBoundedList(["xx", "xx", "xx", "xx"], maximum);
    const result = byteBoundedMappedList([0, 1, 2, 3], maximum, (item) => {
      visited.push(item);
      if (visited.length > expected.items.length + 1)
        throw new Error("Projected beyond the first rejected candidate");
      return "xx";
    });
    expect(result).toEqual(expected);
    expect(visited).toEqual(
      [0, 1, 2, 3].slice(0, Math.min(4, expected.items.length + 1)),
    );
  }
  expect(
    byteBoundedMappedList([], 100, () => {
      throw new Error("No candidate exists");
    }),
  ).toEqual({ items: [], omitted: 0 });
});

it("keeps mapped source order and counts oversized candidates as omitted", () => {
  const visited: string[] = [];
  const result = byteBoundedMappedList(["large", "small"], 10, (item) => {
    visited.push(item);
    return item === "large" ? "x".repeat(20) : "y";
  });
  expect(result).toEqual({ items: [], omitted: 2 });
  expect(visited).toEqual(["large"]);
});

it("retains nothing when the maximum is not a usable count", () => {
  for (const maximum of [Number.NaN, -1, -Infinity]) {
    expect(boundedList([1, 2, 3], maximum)).toEqual({
      items: [],
      omitted: 3,
    });
    expect(byteBoundedList(["a", "b"], maximum)).toEqual({
      items: [],
      omitted: 2,
    });
  }
  expect(boundedList([1, 2], Infinity)).toEqual({ items: [1, 2], omitted: 0 });
});

it("uses a whole-item count in both bounded list paths", () => {
  const items = [1, 2, 3];
  expect(boundedList(items, 1.5, 2)).toEqual({ items: [1], omitted: 4 });
  const collector = new BoundedListCollector<number>(1.5);
  for (const item of items) collector.push(item);
  expect(collector.toList()).toEqual({ items: [1], omitted: 2 });
});
