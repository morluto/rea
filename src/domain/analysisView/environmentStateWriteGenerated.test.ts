import { expect, it } from "vitest";
import { freshUuid } from "./environmentStateWriteGenerated.js";

it("rejects case-only UUID changes beside a large payload and checks changed IDs", () => {
  const id = "123e4567-e89b-42d3-a456-426614174000";
  const next = "123e4567-e89b-42d3-a456-426614174001";
  const evidence = {
    before: { id },
    after: { id: id.toUpperCase(), items: Array<string>(200000).fill("item") },
    call: { body: {} },
    others: [],
  };
  expect(freshUuid(evidence, "id")).toBe(false);
  expect(freshUuid({ ...evidence, after: { id: next } }, "id")).toBe(true);
  expect(
    freshUuid(
      { ...evidence, after: { id: next, other: [next.toUpperCase()] } },
      "id",
    ),
  ).toBe(false);
});
