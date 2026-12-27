import { expect, it } from "vitest";
import { counterAt, withCounter } from "./environmentStateCounters.js";

it("updates an escaped pointer without changing the recorded response", () => {
  const body = { "a/b": { "~count": 2, other: 7 }, "a/b/~count": 11 };
  const path = "/a~1b/~0count";
  const updated = withCounter(body, path, 3);

  expect(counterAt(body, path)).toBe(2);
  expect(counterAt(updated, path)).toBe(3);
  expect(counterAt(updated, "a/b/~count")).toBe(11);
  expect(counterAt(updated, "/a~1b/other")).toBe(7);
});

it("does not create missing counters or treat inherited names as fields", () => {
  const body = { data: {} };
  for (const path of ["/data/missing", "/data/toString"]) {
    expect(counterAt(body, path)).toBeUndefined();
    expect(withCounter(body, path, 1)).toEqual(body);
  }
});
