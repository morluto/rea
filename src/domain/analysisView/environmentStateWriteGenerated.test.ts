import { expect, it } from "vitest";
import { freshUuid } from "./environmentStateWriteGenerated.js";

it("rejects case-only UUID changes beside a large payload and checks changed IDs", () => {
  const id = "123e4567-e89b-42d3-a456-426614174000";
  const next = "123e4567-e89b-42d3-a456-426614174001";
  let reads = 0;
  const items = Array<string>(200000).fill("item");
  const evidence = {
    before: { id },
    after: {
      id: id.toUpperCase(),
      get items() {
        reads++;
        return items;
      },
    },
    call: { body: {} },
    others: [],
  };
  expect(freshUuid(evidence, "id")).toBe(false);
  expect(reads).toBe(0);
  evidence.after.id = next;
  expect(freshUuid(evidence, "id")).toBe(true);
  expect(reads).toBeGreaterThan(0);
  expect(
    freshUuid(
      { ...evidence, after: { id: next, other: [next.toUpperCase()] } },
      "id",
    ),
  ).toBe(false);
});
