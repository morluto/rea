import { expect, it } from "vitest";

import { addToMapSet } from "./addToMapSet.js";

it("lets an existing reader observe distinct values in insertion order", () => {
  const map = new Map<string, Set<string>>();
  addToMapSet(map, "a", "first");
  const held = map.get("a");
  expect(held).toEqual(new Set(["first"]));

  addToMapSet(map, "a", "second");
  addToMapSet(map, "a", "first");

  expect(map.get("a")).toBe(held);
  expect(Array.from(held ?? [])).toEqual(["first", "second"]);
});
