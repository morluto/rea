import { expect, it, vi } from "vitest";
import { ArtifactExpansionBudget } from "./ArtifactExpansionAdmission.js";

it("measures the complete inventory only on refusal and leaves admitted bytes charged", () => {
  const budget = ArtifactExpansionBudget.forArtifact(12, 10, "capacity");
  const measure = vi.fn(() => ({ bytes: 25, precision: "exact" }) as const);
  expect(budget.charge(6, measure)).toBeUndefined();
  expect(measure).not.toHaveBeenCalled();
  const refusal = budget.charge(6, measure);
  expect(measure).toHaveBeenCalledTimes(1);
  expect(refusal).toMatchObject({
    boundary: "capacity",
    readerLimit: { effective_value: 10, required_value: 25 },
  });
  expect(budget.remaining).toBe(4);
});

it("preserves the exact refused sum beyond the safe integer range without debiting it", () => {
  const maximum = Number.MAX_SAFE_INTEGER;
  const budget = new ArtifactExpansionBudget(
    maximum,
    "capacity",
    "artifact_limits.dotnet_bundle.expanded_bytes",
  );
  expect(budget.charge(maximum - 1, "lower-bound")).toBeUndefined();
  const total = String(BigInt(maximum) + 2n);
  expect(budget.charge(3, "lower-bound")).toMatchObject({
    readerLimit: { lower_bound: total, can_increase: false },
  });
  expect(budget.charge(3, "exact")).toMatchObject({
    readerLimit: { required_value: total, can_increase: false },
  });
  expect(budget.charge(1, "exact")).toBeUndefined();
  expect(budget.remaining).toBe(0);
});
