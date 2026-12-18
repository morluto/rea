import { expect, it, vi } from "vitest";
import { malformedInput } from "../domain/parseFailure.js";
import { createAppleDiagnosticBudget } from "./AppleDispatchCoverage.js";
import { createAppleMetadataStringBudget } from "./AppleMetadataStringBudget.js";

vi.mock("../domain/native/nativeCommandOutput.js", () => ({
  NATIVE_COMMAND_OUTPUT_BUDGET_BYTES: 256,
}));

it("charges mapped bytes when a scan fails before producing a string", () => {
  const readCString = vi.fn(
    (
      _address: bigint,
      limit?: number,
      onScanned?: (amount: number) => void,
    ) => {
      const bytesScanned = Math.min((limit ?? 32) + 1, 32);
      onScanned?.(bytesScanned);
      throw malformedInput("macho", "unterminated metadata string in fixture");
    },
  );
  const budget = createAppleMetadataStringBudget({ readCString });
  expect(() => budget.read(1n)).toThrow("unterminated");
  expect(() => budget.read(2n)).toThrow("unterminated");
  expect(() => budget.read(3n)).toThrow("budget");
  expect(readCString.mock.calls.map(([, limit]) => limit)).toEqual([62, 30]);
  expect(budget.partialCoverage()).toMatchObject({
    facet: "metadata_string_budget",
    status: "partial",
    examined: 2,
    decoded: 0,
  });
});

it("reserves output before combining repeated diagnostic parts", () => {
  const diagnostic = createAppleDiagnosticBudget();
  const name = "Fixture".repeat(10);
  const parts = ["method ", name, ": incomplete"];
  expect(diagnostic(...parts)).toBe(parts.join(""));
  expect(diagnostic(...parts)).toBe(parts.join(""));
  expect(() => diagnostic(...parts)).toThrow(/256-byte output allowance/u);
});
