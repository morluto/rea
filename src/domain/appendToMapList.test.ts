import { describe, expect, it } from "vitest";

import { appendToMapList, groupByNonNullKey } from "./appendToMapList.js";

describe("appendToMapList", () => {
  it("creates a new array for an unseen key and appends in-place for existing readers", () => {
    const map = new Map<string, number[]>();
    appendToMapList(map, "alpha", 1);

    const existingBucket = map.get("alpha");
    expect(existingBucket).toEqual([1]);

    appendToMapList(map, "alpha", 2);
    appendToMapList(map, "beta", 3);

    expect(map.get("alpha")).toBe(existingBucket);
    expect(existingBucket).toEqual([1, 2]);
    expect(map.get("beta")).toEqual([3]);
  });
});

describe("groupByNonNullKey", () => {
  it("groups items in observation order and omits items whose key is null", () => {
    const items = [
      { id: 1, group: "a" },
      { id: 2, group: null },
      { id: 3, group: "b" },
      { id: 4, group: "a" },
    ];

    const grouped = groupByNonNullKey(items, (item) => item.group);

    expect([...grouped.entries()]).toEqual([
      [
        "a",
        [
          { id: 1, group: "a" },
          { id: 4, group: "a" },
        ],
      ],
      ["b", [{ id: 3, group: "b" }]],
    ]);
  });

  it("returns an empty map for an empty iterable", () => {
    expect(groupByNonNullKey([], () => "k").size).toBe(0);
  });
});
