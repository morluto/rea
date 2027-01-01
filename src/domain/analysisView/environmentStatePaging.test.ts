import { expect, it } from "vitest";
import { pageBound, startsAtBeginning } from "./environmentStatePaging.js";

it("requires every recorded position to establish the beginning, including repeated names", () => {
  expect(startsAtBeginning(undefined)).toBe(true);
  expect(startsAtBeginning("?offset=0&offset=0&limit=50")).toBe(true);
  for (const query of [
    "?offset=0&offset=2&limit=50",
    "?page=1&size=50",
    "?start=1&_end=50",
    "?_start=2&_end=50",
    "?offset=9007199254740992",
    "?offset=NaN",
    "?limit=unknown",
    "?name=Alpha",
  ])
    expect(startsAtBeginning(query), query).toBe(false);
});

it("does not infer a page bound from unsafe numeric query values", () => {
  for (const query of [
    "?_start=999999999999999999999999&_end=100",
    "?limit=9007199254740992",
    "?_start=9007199254740993&_end=9007199254740995",
  ])
    expect(pageBound(query, 5), query).toBeUndefined();
});

it.each(["take", "itemsPerPage", "count"])(
  "bounds %s pages from the first item",
  (name) => {
    const query = `?skip=0&${name}=2`;
    expect(startsAtBeginning(query)).toBe(true);
    expect(startsAtBeginning(`?skip=1&${name}=2`)).toBe(false);
    expect(pageBound(query, 2)).toBe(2);
    expect(pageBound(`?${name}=0`, 2)).toBeUndefined();
  },
);
