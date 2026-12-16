import { expect, it } from "vitest";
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
