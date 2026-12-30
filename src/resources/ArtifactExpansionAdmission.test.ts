import { expect, it, vi } from "vitest";
import {
  chargeArtifactExpansion,
  createArtifactExpansionBudget,
} from "./ArtifactExpansionAdmission.js";

it("measures the complete inventory only on refusal and leaves admitted bytes charged", () => {
  const budget = createArtifactExpansionBudget(12, 10);
  const measure = vi.fn(() => ({ bytes: 25, precision: "exact" }) as const);
  expect(
    chargeArtifactExpansion(budget, 6, "capacity", measure),
  ).toBeUndefined();
  expect(measure).not.toHaveBeenCalled();
  const refusal = chargeArtifactExpansion(budget, 6, "capacity", measure);
  expect(measure).toHaveBeenCalledTimes(1);
  expect(refusal).toMatchObject({
    boundary: "capacity",
    readerLimit: { effective_value: 10, required_value: 25 },
  });
  expect(budget.remaining).toBe(4);
});
