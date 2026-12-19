import { expect, it, vi } from "vitest";
import { disagreesWithCall } from "./environmentStateWriteCalls.js";

it("detects a retained generated field late in a wide update", () => {
  const rules = Array.from({ length: 6000 }, (_, i) => ({
    field: "fresh" + i,
    rule: "unique" as const,
  }));
  const kept = Array.from({ length: 6000 }, (_, i) => "held" + i);
  const call = { written: {}, after: {}, kept };
  expect(disagreesWithCall(rules, call)).toBe(false);
  kept.push("fresh5999");
  expect(disagreesWithCall(rules, call)).toBe(true);
  expect(disagreesWithCall([{ field: "fresh5999", rule: "echo" }], call)).toBe(
    false,
  );
});

it("checks the first generated field before indexing retained fields", () => {
  const kept = ["fresh", "held"];
  const iterateKept = vi.spyOn(kept, Symbol.iterator);
  expect(
    disagreesWithCall([{ field: "fresh", rule: "unique" }], {
      written: {},
      after: {},
      kept,
    }),
  ).toBe(true);
  expect(iterateKept).not.toHaveBeenCalled();
});
